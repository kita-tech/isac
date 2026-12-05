import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

/** クラス名をつなぎ、Tailwind のぶつかるクラスは後ろを残す（shadcn/ui の cn）。 */
export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}
