/** Живые показания дока. Раскрытие панели не меняет сами значения. */
import { animate } from "motion";
import { reducedMotion, type MotionCtrl } from "./motionPop";

export type TickFmt = (n: number) => string;

type TickState = { shown: number; target: string; ctrl?: MotionCtrl };
const ticks = new WeakMap<HTMLElement, TickState>();

export function tickNumber(el: HTMLElement, to: number | null, fmt: TickFmt): void {
  const prev = ticks.get(el);
  if (to == null || !Number.isFinite(to)) {
    prev?.ctrl?.stop();
    ticks.delete(el);
    el.textContent = "…";
    return;
  }
  const target = fmt(to);
  if (prev?.target === target) return;
  prev?.ctrl?.stop();
  // Составные показания и смену разрядности/единиц показываем целиком.
  const shape = (text: string) => text.replace(/[0-9]/g, "#");
  if (!prev || /^\d+\/\d+$/.test(target) ||
      shape(el.textContent ?? "") !== shape(target) || reducedMotion()) {
    el.textContent = target;
    ticks.set(el, { shown: to, target });
    return;
  }
  const state: TickState = { shown: prev.shown, target };
  ticks.set(el, state);
  state.ctrl = animate(state.shown, to, {
    duration: 0.45,
    ease: "easeOut",
    onUpdate: (value) => {
      state.shown = Number(value);
      el.textContent = fmt(state.shown);
    },
    onComplete: () => {
      state.shown = to;
      state.ctrl = undefined;
      el.textContent = target;
    },
  }) as MotionCtrl;
}
