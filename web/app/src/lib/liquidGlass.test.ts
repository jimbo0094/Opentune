// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it } from 'vitest';
import { useAppearance } from '@/state/appearance';
import { displacementPixels, useLiquidGlass } from './liquidGlass';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const at = (data: Uint8ClampedArray, width: number, x: number, y: number) => {
  const i = (y * width + x) * 4;
  return [data[i]!, data[i + 1]!];
};

let root: ReturnType<typeof createRoot> | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = '';
  useAppearance.getState().update({ liquidGlass: true });
});

it('leaves the middle of the glass still', () => {
  const data = displacementPixels(200, 60, 30, 20);
  expect(at(data, 200, 100, 30)).toEqual([128, 128]);
});

it('pulls the backdrop inward at each edge, most at the rim', () => {
  const width = 200;
  const data = displacementPixels(width, 60, 30, 20);
  // Left and right ends: sampling moves toward the centre across; top and bottom: down and up.
  expect(at(data, width, 0, 30)[0]).toBeGreaterThan(210);
  expect(at(data, width, 199, 30)[0]).toBeLessThan(46);
  expect(at(data, width, 100, 0)[1]).toBeGreaterThan(200);
  expect(at(data, width, 100, 59)[1]).toBeLessThan(56);
  // Further in, the bend is gentler.
  expect(at(data, width, 100, 8)[1]).toBeLessThan(at(data, width, 100, 1)[1]!);
  expect(at(data, width, 100, 8)[1]).toBeGreaterThan(128);
});

it('bends corners along their diagonal', () => {
  const data = displacementPixels(100, 100, 30, 20);
  const [x, y] = at(data, 100, 3, 3);
  expect(x).toBeGreaterThan(150);
  expect(y).toBeGreaterThan(150);
  expect(Math.abs(x! - y!)).toBeLessThan(3);
});

it('applies CSS Liquid Glass on non-Chromium browsers and clears it when disabled', () => {
  function Pill() {
    const ref = useLiquidGlass<HTMLDivElement>(20, 20);
    return createElement('div', { ref });
  }
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(createElement(Pill)));
  const pill = host.firstElementChild as HTMLElement;
  expect(pill.dataset.liquid).toBe('css');
  expect(pill.style.getPropertyValue('--liquid-filter')).toBe('');

  act(() => useAppearance.getState().update({ liquidGlass: false }));
  expect(pill.dataset.liquid).toBeUndefined();
});
