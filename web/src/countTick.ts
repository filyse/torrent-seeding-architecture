/** Живые показания дока. Раскрытие панели не меняет сами значения. */
import { animate } from "motion";
import { reducedMotion, type MotionCtrl } from "./motionPop";

export type TickFmt = (n: number) => string;

type TickState = { shown: number; target: string; ctrl?: MotionCtrl };
const ticks = new WeakMap<HTMLElement, TickState>();

/** Вертикальные ленты нарисованы в CSS. В тексте остаётся только текущее значение. */
export function rollDockDigits(dock: HTMLElement): void {
  if (reducedMotion()) return;
  for (const el of dock.querySelectorAll<HTMLElement>(".tray-toggle__val")) {
    const text = el.textContent ?? "";
    const ratio = /^\d+\/\d+$/.test(text);
    if (!/\d/.test(text)) continue;
    let column = 0;
    el.replaceChildren(...Array.from(text, (char) => {
      if (!/\d/.test(char)) return char;
      const slot = document.createElement("span");
      slot.className = "dock-digit";
      const reel = document.createElement("span");
      // В дроби прокручиваем копии настоящих цифр синхронно (без «19/10»).
      const steps = ratio ? 2 : 6;
      reel.dataset.reel = Array.from({ length: steps }, (_, i) =>
        ratio ? char : String((Number(char) + 10 - steps + i) % 10),
      ).join("\n");
      reel.style.setProperty("--travel", steps * 100 + "%");
      reel.style.animationDuration = (ratio ? 560 : 570 + 36 * column++) + "ms";
      reel.textContent = char;
      slot.append(reel);
      return slot;
    }));
  }
}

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
