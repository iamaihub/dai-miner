import QRCode from 'qrcode';

export function qrDataUrl(text) {
  return QRCode.toDataURL(String(text || ''), {
    width: 280,
    margin: 1,
    errorCorrectionLevel: 'M',
    color: { dark: '#0A0C0D', light: '#ffffff' },
  });
}
