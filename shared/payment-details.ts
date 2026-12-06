export const PAYMENT_PROOF_MAX_BYTES = 2 * 1024 * 1024

export type PaymentDetails = {
  paymentBank: string
  paymentReference: string
  paymentProof: string
}

export const parsePaymentImage = (value: unknown, purpose: 'payment screenshot' | 'payment QR code') => {
  const image = typeof value === 'string' ? value : ''
  const match = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(image)
  if (!match || match[2].length % 4 !== 0) {
    throw Object.assign(new Error(`Upload a PNG, JPEG, or WebP ${purpose}.`), { status: 400 })
  }
  const padding = match[2].endsWith('==') ? 2 : match[2].endsWith('=') ? 1 : 0
  const imageBytes = match[2].length * 3 / 4 - padding
  if (imageBytes < 1 || imageBytes > PAYMENT_PROOF_MAX_BYTES) {
    throw Object.assign(new Error(`The ${purpose} must be no larger than 2 MB.`), { status: 400 })
  }
  return image
}

export const parsePaymentDetails = (
  bankValue: unknown,
  referenceValue: unknown,
  proofValue: unknown,
): PaymentDetails => {
  const paymentBank = typeof bankValue === 'string' ? bankValue.trim() : ''
  const paymentReference = typeof referenceValue === 'string' ? referenceValue.trim() : ''
  const paymentProof = parsePaymentImage(proofValue, 'payment screenshot')

  if (!paymentBank || paymentBank.length > 120) {
    throw Object.assign(new Error('Enter a bank or payment provider name (up to 120 characters).'), { status: 400 })
  }
  if (!paymentReference || paymentReference.length > 120) {
    throw Object.assign(new Error('Enter a payment reference number (up to 120 characters).'), { status: 400 })
  }

  return { paymentBank, paymentReference, paymentProof }
}
