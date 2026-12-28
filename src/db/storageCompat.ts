import { admin } from '../config/firebase';

export function getStorage() {
  return admin.storage();
}
