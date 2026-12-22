const dailyCopy = /^academiccloud-schema\d+-(\d{8})-[0-9a-f]{8}\.sqlite$/u;

export function offhostKeepCount(value: string): number {
  const count = Number(value);
  if (!/^\d+$/u.test(value) || !Number.isSafeInteger(count)) {
    throw new Error("Off-host retention requires a nonnegative integer.");
  }
  return Math.max(3, count);
}

export function planOffhostPrune(names: string[], verified: string, keep: number): string[] {
  if (!Number.isSafeInteger(keep) || keep < 3 || !dailyCopy.test(verified) || !names.includes(verified)) {
    throw new Error("Cannot plan off-host retention without the verified daily copy and a valid retention count.");
  }
  const previous = names.flatMap(name => {
    const match = dailyCopy.exec(name);
    return name !== verified && match ? [{ name, day: match[1]! }] : [];
  });
  previous.sort((a, b) => b.day.localeCompare(a.day) || b.name.localeCompare(a.name));
  return previous.slice(keep - 1).map(copy => copy.name);
}
