const DIGITS = ['không', 'một', 'hai', 'ba', 'bốn', 'năm', 'sáu', 'bảy', 'tám', 'chín'];
const SCALES = ['', 'nghìn', 'triệu', 'tỷ', 'nghìn tỷ', 'triệu tỷ'];

function readThreeDigits(num, showZeroHundred) {
  const h = Math.floor(num / 100);
  const t = Math.floor((num % 100) / 10);
  const u = num % 10;
  const parts = [];

  if (h > 0 || showZeroHundred) {
    parts.push(`${DIGITS[h]} trăm`);
  }

  if (t > 1) {
    parts.push(`${DIGITS[t]} mươi`);
    if (u === 1) parts.push('mốt');
    else if (u === 4) parts.push('tư');
    else if (u === 5) parts.push('lăm');
    else if (u > 0) parts.push(DIGITS[u]);
  } else if (t === 1) {
    parts.push('mười');
    if (u === 5) parts.push('lăm');
    else if (u > 0) parts.push(DIGITS[u]);
  } else if (u > 0) {
    if (h > 0 || showZeroHundred) parts.push('lẻ');
    parts.push(DIGITS[u]);
  }

  return parts.join(' ');
}

export function vndToVietnameseWords(value) {
  const n = Math.round(Number(String(value ?? 0).replace(/,/g, '').trim()));
  if (!Number.isFinite(n)) return '';
  if (n === 0) return 'không';
  const negative = n < 0;
  let rem = Math.abs(n);
  const groups = [];
  while (rem > 0) {
    groups.push(rem % 1000);
    rem = Math.floor(rem / 1000);
  }

  const out = [];
  for (let i = groups.length - 1; i >= 0; i--) {
    const g = groups[i];
    if (g === 0) continue;
    const isLeading = i === groups.length - 1;
    const chunk = readThreeDigits(g, !isLeading);
    const scale = SCALES[i] || '';
    out.push(scale ? `${chunk} ${scale}` : chunk);
  }

  const text = out.join(' ').replace(/\s+/g, ' ').trim();
  return negative ? `âm ${text}` : text;
}

export function formatPaymentAnnouncement(tx, {
  prefix = 'Thanh toán thành công. Đã nhận',
  currencyWord = 'đồng',
  includeSender = false,
  includeDescription = false,
  template = null,
} = {}) {
  const amount = Math.round(Number(tx?.amount ?? tx?.creditAmount ?? 0));
  const words = vndToVietnameseWords(amount);
  if (typeof template === 'function') {
    return String(template(tx, words)).trim();
  }
  const parts = [`${prefix} ${words} ${currencyWord}`.replace(/\s+/g, ' ').trim()];
  if (includeSender && tx?.benAccountName) {
    parts.push(`từ ${String(tx.benAccountName).trim()}`);
  }
  if (includeDescription && tx?.description) {
    parts.push(`nội dung ${String(tx.description).trim()}`);
  }
  return `${parts.join(', ')}.`;
}
