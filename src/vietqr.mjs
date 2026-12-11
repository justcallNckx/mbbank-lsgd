function tlv(tag, value) {
  const str = String(value ?? '');
  return `${tag}${String(Buffer.byteLength(str, 'utf8')).padStart(2, '0')}${str}`;
}

export function crc16CcittFalse(input) {
  let crc = 0xffff;
  const buf = Buffer.from(String(input), 'utf8');
  for (const byte of buf) {
    crc ^= byte << 8;
    for (let i = 0; i < 8; i++) {
      crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

export function buildVietQrPayload({
  accountNo,
  amount = 0,
  description = '',
  bin = '970422',
  serviceCode = 'QRIBFTTA',
} = {}) {
  if (!accountNo) throw new Error('accountNo is required');
  const cleanAmt = Math.round(Number(amount || 0));
  const isDynamic = cleanAmt > 0;
  const beneficiary = tlv('00', bin) + tlv('01', String(accountNo).trim());
  const merchantInfo = tlv('00', 'A000000727') + tlv('01', beneficiary) + tlv('02', serviceCode);

  let body = '';
  body += tlv('00', '01');
  body += tlv('01', isDynamic ? '12' : '11');
  body += tlv('38', merchantInfo);
  body += tlv('53', '704');
  if (isDynamic) body += tlv('54', String(cleanAmt));
  body += tlv('58', 'VN');
  const memo = String(description || '').trim();
  if (memo) body += tlv('62', tlv('08', memo.slice(0, 99)));
  body += '6304';
  return `${body}${crc16CcittFalse(body)}`;
}

export function buildVietQrImageUrl({
  accountNo,
  amount = 0,
  description = '',
  accountName = '',
  bankId = 'MB',
  template = 'compact2',
} = {}) {
  if (!accountNo) throw new Error('accountNo is required');
  const params = new URLSearchParams();
  const cleanAmt = Math.round(Number(amount || 0));
  if (cleanAmt > 0) params.set('amount', String(cleanAmt));
  if (description) params.set('addInfo', String(description).trim());
  if (accountName) params.set('accountName', String(accountName).trim());
  const qs = params.toString();
  const base = `https://img.vietqr.io/image/${encodeURIComponent(bankId)}-${encodeURIComponent(String(accountNo).trim())}-${encodeURIComponent(template)}.png`;
  return qs ? `${base}?${qs}` : base;
}
