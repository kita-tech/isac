import { defineHandler } from 'void';
import { fetchHealth } from '../../server/upstream';

export const GET = defineHandler(async () => await fetchHealth());
