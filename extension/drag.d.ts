export interface DragPoint { x: number; y: number }
export function interpolateDragPath(path: DragPoint[], maxMoves?: number): DragPoint[];
export function dispatchDragGesture(options: {
  path: DragPoint[];
  send: (method: string, params: Record<string, any>) => Promise<unknown>;
  subscribe: (handler: (event: { data: unknown }) => void) => () => void;
  check?: () => void;
  durationMs?: number;
  holdMs?: number;
}): Promise<{ point: DragPoint; mode: 'html' | 'pointer' }>;
