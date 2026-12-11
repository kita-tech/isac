// 記憶の場面（scenes）をバッジで並べる。無いときの見せ方は sceneState が決める。
import { Badge } from '@/components/ui/badge';
import { sceneLabel, sceneState } from '@/lib/scenes';
import type { Memory } from '@/lib/types';

/** blank: 場面がまだ付かない・要らない記憶（暫定・todo）で出す文字。 */
export function SceneList({ memory, blank = '' }: { memory: Memory; blank?: string }) {
  const state = sceneState(memory);
  return (
    <div className="flex flex-wrap gap-1" data-testid="scenes">
      {state === 'labels' &&
        memory.scenes.map((s) => (
          <Badge key={s} variant="secondary">
            {sceneLabel(s)}
          </Badge>
        ))}
      {state === 'missing' && <span className="text-muted-foreground">なし</span>}
      {state === 'blank' && blank}
    </div>
  );
}
