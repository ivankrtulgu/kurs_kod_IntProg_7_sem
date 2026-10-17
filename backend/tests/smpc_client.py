"""Зеркало браузерного ядра маскирования на Python для тестов релея.

Протокол — попарные аддитивные маски (secure aggregation в духе Bonawitz/SPDZ).
Сервер не шифрует и не расшифровывает ничего: каждый эксперт сам зашумляет свои
значения масками, выведенными из общих секретов с каждым другим слотом, а сервер
только складывает зашумлённые векторы. Маски взаимно уничтожаются при сложении,
поэтому `Σ_i y_i[j] = Σ_i v_i[j]`, и при этом отдельный `y_i[j]` не равен ничьей
оценке.

Что выводится (crypto.ts:derivePairMask):

    ECDH(myPriv, peerPub) -> HKDF-SHA256(salt, info) -> 32 байта
    mask = первые 4 байта как uint32 & 0x7fffffff

`info` привязан к упорядоченной паре слотов (lo, hi): обе стороны считают контекст
с `lo = min(i,l)`, `hi = max(i,l)`, поэтому секрет и маска совпадают. Порядок
важен, иначе стороны вывели бы разные маски и суммы не сошлись бы.

Знак: слот `lo` прибавляет маску, слот `hi` вычитает её. Сумма по всем слотам
пары равна нулю — это и есть сокращение масок.

Соль `SHA-256("|".join(sorted(все публичные ключи)))` привязывает маски к СОСТАВУ
сессии: маска, выведённая в одном наборе слотов, не совпадёт с маской в другом.
Именно поэтому замаскированную долю нельзя отправить по неполному составу (сервер
отвечает 409), и именно поэтому смена публичного ключа ломает всю сессию — она меняет
соль И участвует в каждом попарном секрете.

Вся случайность здесь отсутствует: маски детерминированы ключами и lobby_id. Это
не ослабление: маска — функция секрета ECDH, недоступного серверу, а не «разовая
соль». Детерминизм нужен тестам, чтобы падение было воспроизводимо.
"""

from __future__ import annotations

import base64
import hashlib
from dataclasses import dataclass
from typing import Final, Literal

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

#: Что маскируется: оценка альтернативы, ранжировка, выведенная из оценок (для
#: `scores`), либо поправка на неразличимость T_k.
ShareKind = Literal["value", "tie", "rank"]

#: Версия протокола в контексте вывода маски — отделяет схемы несовместимо.
PROTOCOL_FORMAT_VERSION: Final[str] = "smpc-mask-v1"

#: Границы числа слотов, продублированные из splitSecret.ts / lobbies.ts модели.
MIN_SHARES: Final[int] = 3
MAX_SHARES: Final[int] = 100

#: Максимум модуля ОДНОЙ попарной маски: 2^31-1. При N слотах суммарный размах
#: шума не превосходит (N-1)·2^31, что при N=100 есть ~2.1e11 — на порядки меньше
#: серверного `MAX_MASKED_ABS` (2^48 ≈ 2.8e14) и точно представимо в float64.
MAX_MASK: Final[int] = 2_147_483_647

#: `alt_index` для маски T_k. На проводе у поправки альтернативы нет, а в контексте
#: поле нужно лишь ради уникальности: ровно то же значение выбрано во фронтенде.
TIE_ALT_INDEX: Final[int] = 0


class SmpcError(ValueError):
    """Клиентский протокол отвергнут: значение, слот или контекст не годятся."""


# --------------------------------------------------------------------------- #
# Ключи и контекст
# --------------------------------------------------------------------------- #


def _b64_bytes(text: str) -> bytes:
    """Декодировать base64 с провода снисходительно: любой алфавит, без паддинга.

    Браузер срезает ``=`` и говорит на base64url, поэтому строгий декодер с
    обязательным паддингом отверг бы значения, которые реальный клиент выдаёт.
    Одно место на весь модуль: ни один тест не должен молча предполагать более
    строгий формат, чем продакшн.
    """
    standard = text.replace("-", "+").replace("_", "/")
    return base64.b64decode(standard + "=" * (-len(standard) % 4), validate=True)


def _private_scalar(seed: str) -> int:
    """Приватный скаляр из хэша строки — детерминированные ключи для тестов."""
    order = int(ec.SECP256R1().group_order)
    digest = hashlib.sha256(seed.encode("utf-8")).digest()
    return int.from_bytes(digest, "big") % (order - 1) + 1


@dataclass(frozen=True, slots=True)
class Expert:
    """Один слот сессии: пара ключей ECDH P-256 и имя для отладки."""

    slot: int
    username: str
    private_key: ec.EllipticCurvePrivateKey
    public_key: str

    @property
    def public_key_object(self) -> ec.EllipticCurvePublicKey:
        """Публичный ключ как объект ``ec`` — то, что нужно ECDH на другой стороне."""
        return self.private_key.public_key()


def make_expert(slot: int, username: str, seed: str) -> Expert:
    """Эксперт с детерминированной парой ключей.

    Публичный ключ — SPKI DER, base64url, без паддинга: байт-в-байт то, что шлёт
    браузер (`frontend/src/smpc/crypto.ts`, ``PUBLIC_KEY_WIRE_FORMAT``). Тестовый
    клиент раньше чеканил голую точку SEC1 в стандартном base64 — ДРУГОЙ формат,
    из-за чего обе стороны соглашались сами с собой, все бэкенд-тесты проходили, а
    реальный клиент получал «public_key is not valid base64». Расхождение было
    видно только в браузере, поэтому клиент теперь производит настоящий формат.
    """
    private = ec.derive_private_key(_private_scalar(f"{seed}/{username}"), ec.SECP256R1())
    spki = private.public_key().public_bytes(
        serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo
    )
    return Expert(
        slot=slot,
        username=username,
        private_key=private,
        public_key=base64.urlsafe_b64encode(spki).decode("ascii").rstrip("="),
    )


def make_ring(count: int, *, seed: str = "ring", prefix: str = "e") -> list[Expert]:
    """Кольцо слотов `0..count-1` с детерминированными ключами."""
    if count < MIN_SHARES:
        raise SmpcError(f"кольцо короче {MIN_SHARES} слотов бессмысленно")
    return [make_expert(slot, f"{prefix}{slot}", f"{seed}/{count}") for slot in range(count)]


def public_key_set(ring: list[Expert]) -> list[str]:
    """Набор публичных ключей ВСЕХ слотов, включая свой: из него выводится соль."""
    return [expert.public_key for expert in ring]


def context_salt(all_public_keys: list[str]) -> bytes:
    """`SHA-256(utf8(sorted(keys).join('|')))` — соль, привязывающая к составу."""
    if not all_public_keys:
        raise SmpcError("набор публичных ключей сессии пуст: соль контекста не определена")
    return hashlib.sha256("|".join(sorted(all_public_keys)).encode("utf-8")).digest()


def mask_info(lobby_id: int, low_slot: int, high_slot: int, alt_index: int, kind: ShareKind) -> str:
    """Контекст вывода маски пары: лобби, упорядоченная пара слотов, альтернатива, тип.

    Пара упорядочена (`low < high`): обе стороны обязаны собрать одну и ту же
    строку, иначе HKDF даст разные байты и маски не сократятся.
    """
    if low_slot >= high_slot:
        raise SmpcError("слоты пары должны быть упорядочены строго: low < high")
    if alt_index < 0:
        raise SmpcError(f"индекс альтернативы должен быть ≥ 0, получено: {alt_index}")
    return (
        f"{PROTOCOL_FORMAT_VERSION}|lobby:{lobby_id}|lo:{low_slot}|hi:{high_slot}"
        f"|alt:{alt_index}|kind:{kind}"
    )


# --------------------------------------------------------------------------- #
# Ранжировка, выведенная из оценок (для канала рангов типа `scores`)
# --------------------------------------------------------------------------- #


def _largest_remainder(exact: list[float]) -> list[int]:
    """Largest-Remainder (§4.5): целые ранги с сохранением суммы ``n(n+1)/2``.

    Точный зеркальный близнец ``app.services.aggregation.largest_remainder_ranks``
    и ``frontend/src/smpc/ranks.ts::largestRemainderIntegerize``. Продублирован
    здесь намеренно: этот модуль — самостоятельное зеркало браузерного ядра, и
    импорт серверного кода в него свёл бы «проверку клиента» к проверке сервера.
    """
    n = len(exact)
    base = [int(value // 1) for value in exact]
    remainder = n * (n + 1) // 2 - sum(base)
    fractions = sorted(range(n), key=lambda index: (-(exact[index] - base[index]), index))
    for index in fractions[:remainder]:
        base[index] += 1
    return base


def induced_ranks(scores: list[int]) -> list[int]:
    """Порядок, заданный оценками, как целые ранги (``higher_better``).

    Ровно то, что делает браузер перед отправкой канала рангов: равные оценки —
    это ничья, их точный средний ранг одинаков, а Largest-Remainder возвращает
    целые ранги, сохраняя ``Σ r_j = n(n+1)/2``. Результат — по индексу
    альтернативы, как и оценки.
    """
    n = len(scores)
    order = sorted(range(n), key=lambda index: (-scores[index], index))
    exact = [0.0] * n
    start = 1
    position = 0
    while position < n:
        end = position
        while end + 1 < n and scores[order[end + 1]] == scores[order[position]]:
            end += 1
        size = end - position + 1
        rank = start + (size - 1) / 2
        for member in range(position, end + 1):
            exact[order[member]] = rank
        start += size
        position = end + 1
    return _largest_remainder(exact)


# --------------------------------------------------------------------------- #
# Вывод и применение масок
# --------------------------------------------------------------------------- #


def pair_mask(
    *,
    lobby_id: int,
    low: Expert,
    high: Expert,
    salt: bytes,
    alt_index: int,
    kind: ShareKind,
) -> int:
    """Одна маска для пары слотов: `HKDF(ECDH(low.priv, high.pub))[:4] & 0x7fffffff`.

    Считающая сторона всегда берёт приватный ключ МЛАДШЕГО слота и публичный
    СТАРШЕГО, так что обе стороны одной пары получают одинаковый секрет.
    """
    if low.slot >= high.slot:
        raise SmpcError("пара должна быть упорядочена: слот low меньше слота high")
    info = mask_info(lobby_id, low.slot, high.slot, alt_index, kind)
    shared = low.private_key.exchange(ec.ECDH(), high.public_key_object)
    if len(shared) != 32:
        raise SmpcError(f"ECDH дал {len(shared)} байт вместо 32: P-256 не сошлась")
    okm = HKDF(
        algorithm=hashes.SHA256(),
        length=32,
        salt=salt,
        info=info.encode("utf-8"),
    ).derive(shared)
    return int.from_bytes(okm[:4], "big") & MAX_MASK


def _mask_scalar(
    *,
    value: int,
    my_slot: int,
    ring: list[Expert],
    salt: bytes,
    lobby_id: int,
    alt_index: int,
    kind: ShareKind,
) -> int:
    """`y = v + Σ_{others} sign·mask`: прибавить маски младших, вычесть маски старших.

    Слот, который в паре младший, прибавляет общую маску; старший — вычитает. Так
    сумма по всем слотам пары равна нулю, и маски сокращаются.
    """
    if not isinstance(value, int) or isinstance(value, bool):
        raise SmpcError(f"значение должно быть целым числом, получено: {value!r}")
    by_slot = {expert.slot: expert for expert in ring}
    if my_slot not in by_slot:
        raise SmpcError(f"слот {my_slot} отсутствует в кольце")
    total = value
    for peer in ring:
        if peer.slot == my_slot:
            continue
        low_slot, high_slot = sorted((my_slot, peer.slot))
        mask = pair_mask(
            lobby_id=lobby_id,
            low=by_slot[low_slot],
            high=by_slot[high_slot],
            salt=salt,
            alt_index=alt_index,
            kind=kind,
        )
        total += mask if my_slot == low_slot else -mask
    return total


def masked_values(
    *,
    values: list[int],
    my_slot: int,
    ring: list[Expert],
    all_public_keys: list[str],
    lobby_id: int,
) -> list[int]:
    """Замаскировать вектор оценок: по одной независимой маске на альтернативу."""
    salt = context_salt(all_public_keys)
    return [
        _mask_scalar(
            value=value,
            my_slot=my_slot,
            ring=ring,
            salt=salt,
            lobby_id=lobby_id,
            alt_index=alt_index,
            kind="value",
        )
        for alt_index, value in enumerate(values)
    ]


def masked_tie(
    *,
    value: int,
    my_slot: int,
    ring: list[Expert],
    all_public_keys: list[str],
    lobby_id: int,
) -> int:
    """Замаскировать поправку T_k (тип ``tie``, альтернатива не участвует)."""
    return _mask_scalar(
        value=value,
        my_slot=my_slot,
        ring=ring,
        salt=context_salt(all_public_keys),
        lobby_id=lobby_id,
        alt_index=TIE_ALT_INDEX,
        kind="tie",
    )


def masked_ranks(
    *,
    values: list[int],
    my_slot: int,
    ring: list[Expert],
    all_public_keys: list[str],
    lobby_id: int,
) -> list[int]:
    """Замаскировать ранжировку, выведенную из оценок (тип ``rank``, для `scores`).

    Отдельный ``kind`` гарантирует, что маски канала рангов не совпадут с масками
    оценок даже при одном ``alt_index``: сервер складывает этот канал в суммы
    рангов ``R_j`` независимо от сумм оценок.
    """
    salt = context_salt(all_public_keys)
    return [
        _mask_scalar(
            value=value,
            my_slot=my_slot,
            ring=ring,
            salt=salt,
            lobby_id=lobby_id,
            alt_index=alt_index,
            kind="rank",
        )
        for alt_index, value in enumerate(values)
    ]


__all__ = [
    "MAX_MASK",
    "MAX_SHARES",
    "MIN_SHARES",
    "PROTOCOL_FORMAT_VERSION",
    "TIE_ALT_INDEX",
    "Expert",
    "ShareKind",
    "SmpcError",
    "context_salt",
    "induced_ranks",
    "make_expert",
    "make_ring",
    "mask_info",
    "masked_ranks",
    "masked_tie",
    "masked_values",
    "pair_mask",
    "public_key_set",
]
