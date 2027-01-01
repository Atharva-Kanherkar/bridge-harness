import { clsx } from "clsx";
import { spell } from "./setupView";

const DIGITS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];

/** The time a setup has taken. Each digit rolls to the next one. */
export function SetupClock({ ms }: { ms: number }) {
  const { number, unit } = spell(ms);
  const digits = [...String(number)];
  return <span role="timer" aria-label={`${number} ${unit}`} className="flex">
    <span aria-hidden="true" className="flex">
      {digits.map((digit, at) => <span key={digits.length - at} className="setup-digit -my-1 h-11 w-[1ch] overflow-hidden">
        <span className="block transition-transform duration-700 ease-out-bridge" style={{ transform: `translateY(${-10 * Number(digit)}%)` }}>
          {DIGITS.map(value => <span key={value} className="block py-1">{value}</span>)}
        </span>
      </span>)}
    </span>
    <span aria-hidden="true" className={clsx("ml-2 text-foreground/50")}>{unit}</span>
  </span>;
}
