import { QRCodeSVG } from "qrcode.react";

// QR Pix sempre gerado localmente do copia-e-cola (pix_payload).
// A imagem do provedor (pix_qr_code) só é fallback sem payload:
// ela já veio quebrada/URL/base64 em formatos variados.
export function PixQrCode({ payload, qrCode, size = 208, className = "" }: {
  payload?: string | null;
  qrCode?: string | null;
  size?: number;
  className?: string;
}) {
  const code = (payload || "").trim();
  if (code) {
    return (
      <div className={`mx-auto bg-white p-2 rounded-lg flex items-center justify-center ${className}`} style={{ width: size + 16, height: size + 16 }}>
        <QRCodeSVG value={code} size={size} bgColor="#ffffff" fgColor="#000000" />
      </div>
    );
  }
  const img = (qrCode || "").trim();
  if (!img) return null;
  const src = img.startsWith("data:") || img.startsWith("http") ? img : `data:image/png;base64,${img}`;
  return <img src={src} alt="QR Code PIX" className={`mx-auto bg-white p-2 rounded-lg ${className}`} style={{ width: size + 16, height: size + 16 }} />;
}
