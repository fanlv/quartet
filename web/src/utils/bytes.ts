export function byteParts(bytes: number, locale: string): { value: string; unit: string } {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  const index = bytes > 0 ? Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1) : 0;
  return {
    value: new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(bytes / 1024 ** index),
    unit: units[index],
  };
}

export function formatBytes(bytes: number, locale: string): string {
  const { value, unit } = byteParts(bytes, locale);
  return `${value} ${unit}`;
}

export function formatCompactCapacity(usedBytes: number, totalBytes: number, locale: string): string {
  const used = byteParts(usedBytes, locale);
  const total = byteParts(totalBytes, locale);
  return used.unit === total.unit
    ? `${used.value} / ${total.value} ${total.unit}`
    : `${used.value} ${used.unit} / ${total.value} ${total.unit}`;
}
