import QRCode from 'qrcode';

const DAI = /^dai[0-9a-f]{40}$/i;
const CLUSTER = /^dai-cluster:[\w.-]{8,128}$/;
const JOIN = /^https:\/\/iamai\.kg\/explorer\/#join\/dai[0-9a-f]{40}$/i;

export function qrTextAllowed(text) {
  const value = String(text || '').trim();
  return DAI.test(value) || CLUSTER.test(value) || JOIN.test(value);
}

export function qrDataUrl(text) {
  return QRCode.toDataURL(String(text || ''), {
    width: 280,
    margin: 1,
    errorCorrectionLevel: 'M',
    color: { dark: '#0A0C0D', light: '#ffffff' },
  });
}
