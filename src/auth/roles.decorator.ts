import { SetMetadata } from '@nestjs/common';

export const ROLES_KEY = 'roles';
export type AppRole = 'UTILISATEUR' | 'COMMERCANT' | 'ADMIN' | 'GESTIONNAIRE_LIVRAISON' | 'LIVREUR';
export const Roles = (...roles: AppRole[]) => SetMetadata(ROLES_KEY, roles);
