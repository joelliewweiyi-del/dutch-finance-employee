// Money is whole cents, as integers, everywhere. Never add floats.

/**
 * Parse an amount string into integer cents.
 * Accepts "1.234,56", "1,234.56", "6050,00", "+796.73", "-6,050.00", "12.5", "-0,99".
 * The decimal separator is the last "," or "." that is followed by one or two digits only.
 */
export function parseAmount(input) {
  if (typeof input === "number") return centsFromNumber(input)
  let s = String(input).trim().replace(/\s|€|EUR/g, "")
  if (s === "") throw new Error("empty amount")
  let sign = 1
  if (s.startsWith("-")) { sign = -1; s = s.slice(1) } else if (s.startsWith("+")) s = s.slice(1)
  const m = s.match(/^(.*?)(?:([.,])(\d{1,2}))?$/)
  const whole = m[1].replace(/[.,]/g, "")
  const frac = (m[3] || "").padEnd(2, "0")
  if (!/^\d*$/.test(whole) || (whole === "" && frac === "00")) throw new Error(`not an amount: ${input}`)
  return sign * (Number(whole || "0") * 100 + Number(frac))
}

/**
 * Convert a JS number in euros (e.g. a value from JSON) to cents without float drift.
 * Rounds half away from zero on the decimal string, so 1.005 becomes 101.
 */
export function centsFromNumber(n) {
  if (n === null || n === undefined || n === "") return 0
  const x = Number(n)
  if (!Number.isFinite(x)) throw new Error(`not a number: ${n}`)
  const neg = x < 0
  const [w, f = ""] = Math.abs(x).toFixed(10).split(".")
  let cents = Number(w) * 100 + Number(f.slice(0, 2).padEnd(2, "0"))
  if (Number(f[2] || "0") >= 5) cents += 1
  return neg ? -cents : cents
}

/** Multiply cents by a percentage, rounded half away from zero. 21% of 1050 cents = 221 cents. */
export function percentOf(cents, rate) {
  const exact = (Math.abs(cents) * Math.round(rate * 1000)) / 100000
  const r = Math.floor(exact + 0.5 + 1e-9)
  return cents < 0 && r ? -r : r
}

/** Format cents the Dutch way: 123456 -> "1.234,56". */
export function formatEUR(cents) {
  const neg = cents < 0
  const a = Math.abs(cents)
  const whole = String(Math.floor(a / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ".")
  return (neg ? "-" : "") + whole + "," + String(a % 100).padStart(2, "0")
}

export function sum(list, f = (x) => x) {
  let t = 0
  for (const x of list) {
    const v = f(x)
    if (!Number.isInteger(v)) throw new Error(`sum of non-integer cents: ${v}`)
    t += v
  }
  return t
}
