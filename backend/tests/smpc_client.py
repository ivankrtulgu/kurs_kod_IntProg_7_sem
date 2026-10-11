"""Зеркало браузерного SMPC-ядра на Python для тестов релея.

Раньше тесты звали `app.services.smpc.split_secret` — серверное разбиение. Его
больше нет и быть не должно: доли делит браузер, а сервер только складывает то,
что слоты опубликовали. Значит, чтобы проверить рельку настоящей криптографией,
нужна копия клиентского ядра целиком:

    ECDH P-256 -> HKDF-SHA256 -> AES-256-GCM,  как в frontend/src/smpc/crypto.ts

Формат на проводе тоже чужой серверу, но всё равно зафиксирован контрактом, и
его проверяет `app.services.smpc.validate_ciphertext`:

    base64( iv(12) || ciphertext+tag(16) )

Ключ конкретной доли выводится из трёх компонент (crypto.ts:9-16):

  1. `ECDH(мой приватный, публичный адресата)` — 32 байта, свои у каждой пары;
  2. соль `SHA-256("|".join(sorted(все публичные ключи)))` — связывает шифротекст
     с СОСТАВОМ сессии: конверт из другого набора слотов не откроется никогда;
  3. `info = smpc-v1|slot:k|alt:j|kind:...` — одновременно HKDF-info и
     AES-GCM additionalData, то есть привязка к слоту, альтернативе и типу.

Про слот в `info`: это слот, **под который шифровали**, то есть слот ПОЛУЧАТЕЛЯ.
Название параметра `senderSlot` у `decryptShare` вводит в заблуждение — там
лежит всё равно слот владельца ящика, а не автор конверта. То же и в тестах
фронтенда: `crypto.test.ts:80` и `protocol.test.ts:51` передают
`recipient.slotIndex`. Смысл привязки такой: доля, адресованная слоту k, должна
не открыться в руках любого другого слота даже при том же ECDH, а «кто её
отправил» в этом контексте не участвует вовсе.

Вся случайность здесь явная и задаётся зерном: `random.Random(seed)` плюс
выведение приватных ключей из хэша. Никаких `secrets`, никаких часов — иначе
тест нельзя повторить, а падение нельзя расследовать.
"""

from __future__ import annotations

import base64
import hashlib
import random
from dataclasses import dataclass
from typing import Final, Literal

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

#: Что именно зашифровано: оценка альтернативы либо поправка на неразличимость.
ShareKind = Literal["value", "tie"]

#: Границы из frontend/src/smpc/splitSecret.ts, продублированные здесь: сервер их
#: не проверяет, но от них зависят инварианты разбиения, которые тест хочет
#: утверждать, а не угадывать.
SHARE_LIMIT: Final[int] = 1_000_000_000
MAX_SHARE_ABS: Final[int] = 2_147_483_647
MIN_SHARES: Final[int] = 3
MAX_SHARES: Final[int] = 20

#: AES-GCM: 96-битный nonce, 128-битный тег; доля — int64 big-endian, 8 байт.
IV_BYTES: Final[int] = 12
SHARE_BYTES: Final[int] = 8
INT64_LIMIT: Final[int] = 1 << 63

#: `alt_index` для доли T_k. Сервер держит поправку отдельным списком `t_shares`
#: и индекс альтернативы в ней не хранит, а в контексте шифрования поле нужно
#: лишь ради уникальности. Ровно то же значение выбрано в sealVote.ts:34.
TIE_ALT_INDEX: Final[int] = 0


class SmpcError(ValueError):
    """Клиентский протокол отвергнут: значение, слот или контекст не годятся."""


# --------------------------------------------------------------------------- #
# Разбиение секрета — зеркало splitSecret.ts
# --------------------------------------------------------------------------- #


def split_secret(value: int, k: int, rng: random.Random) -> list[int]:
    """Разбить `value` на `k` целочисленных долей, сумма которых равна `value`.

    Ровно контракт §3.1 с единственным усилением из splitSecret.ts: замыкающая
    доля перебалансируется, чтобы |share| ≤ 2^31-1 у ВСЕХ долей. Наивная версия
    при K = 20 даёт замыкающую до 1.9e10 по модулю, что противоречит её же
    инварианту № 3.
    """
    if not isinstance(value, int) or isinstance(value, bool):
        raise SmpcError(f"значение должно быть целым числом, получено: {value!r}")
    if not MIN_SHARES <= k <= MAX_SHARES:
        raise SmpcError(f"K должно быть в диапазоне [{MIN_SHARES}, {MAX_SHARES}], получено: {k}")
    if value >= INT64_LIMIT or value < -INT64_LIMIT:
        raise SmpcError(f"значение не помещается в int64: {value}")

    shares = [rng.randint(-SHARE_LIMIT, SHARE_LIMIT) for _ in range(k - 1)]
    closing = value - sum(shares)

    if abs(closing) > MAX_SHARE_ABS:
        overflow = closing - (1 if closing > 0 else -1) * MAX_SHARE_ABS
        spread = k - 1
        per = int(overflow / spread)  # int()/ trunc toward zero, как Math.trunc
        rest = overflow - per * spread
        for position in range(spread):
            shares[position] += per
        cursor = 0
        while rest != 0:
            step = 1 if rest > 0 else -1
            shares[cursor % spread] += step
            rest -= step
            cursor += 1
        closing = value - sum(shares)

    shares.append(closing)
    assert_split(value, k, shares)
    return shares


def assert_split(value: int, k: int, shares: list[int]) -> None:
    """Инварианты §3.1 для готового набора долей."""
    if len(shares) != k:
        raise SmpcError(f"ожидалось {k} долей, получено {len(shares)}")
    for share in shares:
        if abs(share) > MAX_SHARE_ABS:
            raise SmpcError(f"|доля| должна быть < 2^31, получено: {share}")
    if sum(shares) != value:
        raise SmpcError("сумма долей не совпадает с исходным значением")


# --------------------------------------------------------------------------- #
# Ключи и контекст
# --------------------------------------------------------------------------- #


def _b64_bytes(text: str) -> bytes:
    """Decode wire base64 leniently: either alphabet, padding optional.

    The browser strips ``=`` and speaks base64url, so a decoder that insists on
    standard alphabet *with* padding rejects values the real client produces. Kept in
    one place so no test can quietly assume a stricter format than production.
    """
    standard = text.replace("-", "+").replace("_", "/")
    return base64.b64decode(standard + "=" * (-len(standard) % 4), validate=True)


def _point_of(wire_key: str) -> bytes:
    """SEC1 point of a wire key, whatever base64 spelling it arrived in.

    The wire carries SPKI DER; ``ec`` arithmetic needs the bare point. Funnelling both
    through here is what keeps the two representations from being confused again -- the
    confusion previously cost a full round of failing tests and was invisible to the
    suite until the real browser format was adopted.
    """
    loaded = serialization.load_der_public_key(_b64_bytes(wire_key))
    return loaded.public_bytes(
        serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint
    )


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
    def public_bytes(self) -> bytes:
        return _b64_bytes(self.public_key)

    @property
    def point_bytes(self) -> bytes:
        """The bare SEC1 point (0x04 …, 65 bytes) — what ``ec`` maths consumes.

        Deliberately separate from :attr:`public_bytes`, which is the SPKI DER blob on
        the wire. Conflating the two is what let the wire format drift unnoticed: the
        maths was happy with a point while the server expected a blob.
        """
        loaded = serialization.load_der_public_key(self.public_bytes)
        return loaded.public_bytes(
            serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint
        )


def make_expert(slot: int, username: str, seed: str) -> Expert:
    """Эксперт с детерминированной парой ключей. Публичная точка — 65 байт."""
    private = ec.derive_private_key(_private_scalar(f"{seed}/{username}"), ec.SECP256R1())
    # SPKI DER, base64url, no padding — byte-for-byte what the browser sends.
    #
    # The test client used to mint a bare SEC1 point in standard base64, which is a
    # DIFFERENT wire format from the one `frontend/src/smpc/crypto.ts` emits. Because
    # both sides agreed with themselves, every backend test passed while the real
    # client was refused at key-publish time with "public_key is not valid base64".
    # The mismatch was only ever observable through a browser. So the client now
    # produces the real format, and the ECDH maths below still works because it
    # decodes `public_bytes` the same way.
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
    """Набор публичных ключей ВСЕХ слотов, включая свой: соль контекста."""
    return [expert.public_key for expert in ring]


def context_salt(all_public_keys: list[str]) -> bytes:
    """`SHA-256(utf8(sorted(keys).join('|')))` — соль, привязывающая к составу."""
    if not all_public_keys:
        raise SmpcError("набор публичных ключей сессии пуст: соль контекста не определена")
    return hashlib.sha256("|".join(sorted(all_public_keys)).encode("utf-8")).digest()


def share_info(slot: int, alt_index: int, kind: ShareKind) -> str:
    """Контекст доли: слот ПОЛУЧАТЕЛЯ, индекс альтернативы, тип данных."""
    if slot < 0:
        raise SmpcError(f"индекс слота должен быть ≥ 0, получено: {slot}")
    if alt_index < 0:
        raise SmpcError(f"индекс альтернативы должен быть ≥ 0, получено: {alt_index}")
    return f"smpc-v1|slot:{slot}|alt:{alt_index}|kind:{kind}"


def _derive_key(
    *,
    own_private: ec.EllipticCurvePrivateKey,
    peer_public: bytes,
    all_public_keys: list[str],
    info: str,
) -> bytes:
    """`ECDH -> HKDF-SHA256 -> 32 байта AES-256`: ключ одинаков на seal и open."""
    peer = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), peer_public)
    shared = own_private.exchange(ec.ECDH(), peer)
    if len(shared) != 32:
        raise SmpcError(f"ECDH дал {len(shared)} байт вместо 32: P-256 не сошлась")
    return HKDF(
        algorithm=hashes.SHA256(),
        length=32,
        salt=context_salt(all_public_keys),
        info=info.encode("utf-8"),
    ).derive(shared)


def _encode_share(share: int) -> bytes:
    return share.to_bytes(SHARE_BYTES, "big", signed=True)


def _decode_share(payload: bytes) -> int:
    if len(payload) != SHARE_BYTES:
        raise SmpcError(f"доля должна занимать ровно {SHARE_BYTES} байт, получено: {len(payload)}")
    return int.from_bytes(payload, "big", signed=True)


# --------------------------------------------------------------------------- #
# Запечатывание и распечатывание
# --------------------------------------------------------------------------- #


def seal_share(
    *,
    share: int,
    sender: Expert,
    recipient: Expert,
    all_public_keys: list[str],
    alt_index: int,
    kind: ShareKind,
    rng: random.Random,
) -> str:
    """Зашифровать одну долю адресно в слот получателя. Возвращает base64."""
    info = share_info(recipient.slot, alt_index, kind)
    key = _derive_key(
        own_private=sender.private_key,
        peer_public=recipient.point_bytes,
        all_public_keys=all_public_keys,
        info=info,
    )
    iv = rng.randbytes(IV_BYTES)
    sealed = AESGCM(key).encrypt(iv, _encode_share(share), info.encode("utf-8"))
    return base64.b64encode(iv + sealed).decode("ascii")


def open_share(
    *,
    ciphertext: str,
    recipient: Expert,
    sender_public_key: str,
    all_public_keys: list[str],
    alt_index: int,
    kind: ShareKind,
) -> int:
    """Расшифровать долю, лежащую в ящике `recipient`.

    `sender_public_key` — публичный ключ АВТОРА конверта, а в контекст шифрования
    подставляется слот владельца ящика. Несовпадение любого из четырёх компонентов
    (слот, альтернатива, тип, состав сессии) или подмена байтов ломает тег GCM,
    и исключение одно общее: разбирать, что именно не сошлось, нельзя, иначе
    ошибка сама становится оракулом для перебора конвертов.
    """
    info = share_info(recipient.slot, alt_index, kind)
    wire = _b64_bytes(ciphertext)
    if len(wire) < IV_BYTES + 16:
        raise SmpcError(f"шифротекст слишком короткий: {len(wire)} байт")
    key = _derive_key(
        own_private=recipient.private_key,
        peer_public=_point_of(sender_public_key),
        all_public_keys=all_public_keys,
        info=info,
    )
    try:
        opened = AESGCM(key).decrypt(wire[:IV_BYTES], wire[IV_BYTES:], info.encode("utf-8"))
    except Exception as exc:  # noqa: BLE001 — метка GCM различать не должна
        raise SmpcError(
            "не удалось расшифровать долю: неверный слот, индекс альтернативы, "
            "тип данных, состав сессии или подмена шифротекста"
        ) from exc
    return _decode_share(opened)


# --------------------------------------------------------------------------- #
# Протокол обмена
# --------------------------------------------------------------------------- #


@dataclass(frozen=True, slots=True)
class EncryptedBlob:
    """Конверт одного значения: слот получателя плюс шифротекст.

    `alt_index` в объекте — индекс из контекста шифрования, а на проводе он
    обязан стать `null` для доли T_k: у поправки на неразличимость нет
    альтернативы, и `TieShareBlob` отвергает любое число, а не молча пишет NULL.
    Поэтому `as_wire` смотрит на `kind`, а не на `alt_index`.
    """

    alt_index: int
    recipient_slot: int
    ciphertext: str
    kind: ShareKind

    def as_wire(self) -> dict[str, object]:
        """Тело POST: у доли T_k `alt_index` обязателен и равен null."""
        return {
            "alt_index": None if self.kind == "tie" else self.alt_index,
            "recipient_slot": self.recipient_slot,
            "ciphertext": self.ciphertext,
        }


def build_encrypted_shares(
    *,
    value: int,
    my_slot: int,
    ring: list[Expert],
    all_public_keys: list[str],
    alt_index: int,
    kind: ShareKind,
    rng: random.Random,
) -> tuple[int, list[EncryptedBlob]]:
    """Разбить значение по слотам и зашифровать по доле каждому, кроме своего.

    Возвращает `(своя_доля, конверты)`. Своя доля `s_{i,i}` остаётся в тесте и на
    сервер не уходит — именно поэтому в базе её нет в принципе, а не «потому
    что её спрятали».
    """
    if not 0 <= my_slot < len(ring):
        raise SmpcError(f"слот отправителя вне диапазона [0, {len(ring)}): {my_slot}")
    shares = split_secret(value, len(ring), rng)
    blobs: list[EncryptedBlob] = []
    for peer in sorted(ring, key=lambda expert: expert.slot):
        if peer.slot == my_slot:
            continue
        blobs.append(
            EncryptedBlob(
                alt_index=alt_index,
                recipient_slot=peer.slot,
                ciphertext=seal_share(
                    share=shares[peer.slot],
                    sender=ring[my_slot],
                    recipient=peer,
                    all_public_keys=all_public_keys,
                    alt_index=alt_index,
                    kind=kind,
                    rng=rng,
                ),
                kind=kind,
            )
        )
    return shares[my_slot], blobs


def slot_aggregate(received: list[int], own_kept_share: int) -> int:
    """`A_k = Σ_i s_{i,k}`: своя неотправленная доля плюс всё полученное."""
    total = own_kept_share
    for share in received:
        if not isinstance(share, int) or isinstance(share, bool):
            raise SmpcError(f"доля в инбоксе не целая: {share!r}")
        total += share
    return total


__all__ = [
    "MAX_SHARE_ABS",
    "MAX_SHARES",
    "MIN_SHARES",
    "SHARE_BYTES",
    "SHARE_LIMIT",
    "TIE_ALT_INDEX",
    "EncryptedBlob",
    "Expert",
    "SmpcError",
    "assert_split",
    "build_encrypted_shares",
    "context_salt",
    "make_expert",
    "make_ring",
    "open_share",
    "public_key_set",
    "seal_share",
    "share_info",
    "slot_aggregate",
    "split_secret",
]
