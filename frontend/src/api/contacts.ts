import type { Contact, PatchContactRequest } from '../types';
import { apiNoContent, apiRequest } from './client';

/**
 * Адресная книга: люди, с которыми уже обменялись взаимным подтверждением.
 *
 * Создать контакт здесь нельзя — только переименовать или забыть. Появление
 * контакта происходит исключительно через одобрение запроса (`/friend-requests`),
 * потому что ник не доказывает личность: его может занять кто угодно. Если бы
 * `PUT /contacts` существовал, подтверждение было бы декорацией — любой мог бы
 * добавить кого угодно без согласия этого человека.
 *
 * Книга личная: сервер отдаёт `{id, username, created_at, label}` и ничего больше.
 * Оценок здесь нет и быть не может — в таблице `contacts` нет такого столбца.
 */
export function listContacts(): Promise<Contact[]> {
  return apiRequest<Contact[]>('/contacts');
}

/** Переименовать контакт у себя в книге. `label: null` — снять пометку. */
export function patchContact(contactId: number, request: PatchContactRequest): Promise<Contact> {
  return apiRequest<Contact>(`/contacts/${contactId}`, { method: 'PATCH', body: request });
}

/** Забыть человека. Неизвестный ID — тоже `204`: результат совпадает с желаемым. */
export function forgetContact(contactId: number): Promise<true> {
  return apiNoContent(`/contacts/${contactId}`);
}