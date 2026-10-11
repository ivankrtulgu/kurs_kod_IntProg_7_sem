import type { AuthUser, LoginRequest, LoginResponse, RegisterRequest, User } from '../types';
import { apiRequest } from './client';

/** §5.1 `POST /auth/register` → 201 User. */
export function register(request: RegisterRequest): Promise<User> {
  return apiRequest<User>('/auth/register', { method: 'POST', body: request });
}

/** §5.1 `POST /auth/login` → 200 LoginResponse. */
export function login(request: LoginRequest): Promise<LoginResponse> {
  return apiRequest<LoginResponse>('/auth/login', { method: 'POST', body: request });
}

/** §5.1 `GET /auth/me` → 200 User. */
export function me(): Promise<AuthUser> {
  return apiRequest<AuthUser>('/auth/me');
}
