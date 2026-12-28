import type * as Legacy from 'firebase-admin/firestore';
import { isPostgresBackend } from './backendMode';
import * as local from './documentTypes';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const impl: typeof Legacy = isPostgresBackend() ? (local as any) : require('firebase-admin/firestore');

export const FieldValue = impl.FieldValue;
export type FieldValue = Legacy.FieldValue;
export type Firestore = Legacy.Firestore;
export type Query = Legacy.Query;
export type QueryDocumentSnapshot = Legacy.QueryDocumentSnapshot;
