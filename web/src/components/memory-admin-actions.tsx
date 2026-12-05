// 記憶の詳細の、管理者だけの操作（編集・廃止／復元・削除）を置く所。ボタンは Task 10 で足す。
// 詳細の画面は、全体の管理者（GET /me の is_admin）のときだけこれを出す。
import type { Memory } from '@/lib/types';

export function MemoryAdminActions(_props: { memory: Memory; onChanged: () => void }) {
  return null;
}
