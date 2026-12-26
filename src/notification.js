const axios = require('axios');
const { notification } = require('./config');

const { log } = require('./observability');

class PhoneVerificationError extends Error {
  constructor(message, statusCode, code) {
    super(message);
    this.name = 'PhoneVerificationError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

async function verifyWhatsAppNumber(phoneNumber) {
  const number = typeof phoneNumber === 'string' ? phoneNumber.replace(/[\s()-]/g, '').replace(/^\+/, '') : '';
  if (!/^[1-9]\d{7,14}$/.test(number)) {
    throw new PhoneVerificationError('Enter a valid WhatsApp number including its country code.', 400, 'INVALID_PHONE_NUMBER');
  }

  let result;
  try {
    if (!notification.verificationUrl) throw new Error('Verification is not configured');
    const response = await axios.post(notification.verificationUrl, { numbers: [number] }, {
      headers: { apikey: notification.apiKey, 'Content-Type': 'application/json' },
      timeout: 8000,
      maxRedirects: 0
    });
    result = Array.isArray(response.data) && response.data.find((entry) =>
      String(entry?.number).replace(/^\+/, '') === number && typeof entry?.exists === 'boolean');
    if (!result) throw new Error('Invalid verification response');
  } catch {
    // Never attach provider errors, which can contain credentials and phone numbers.
    throw new PhoneVerificationError('We could not verify your WhatsApp number right now. Please try again shortly.', 503, 'WHATSAPP_VERIFICATION_UNAVAILABLE');
  }
  if (!result.exists) {
    throw new PhoneVerificationError('This number is not registered on WhatsApp. Enter a WhatsApp number including its country code.', 400, 'WHATSAPP_NOT_REGISTERED');
  }
  return `+${number}`;
}

class NotificationError extends Error {
  constructor(status) {
    super(status ? `WhatsApp gateway did not accept message (HTTP ${status})` : 'WhatsApp gateway unavailable');
    this.name = 'NotificationError';
    this.statusCode = status;
  }
}

async function sendNotification({ phoneNumber, message }) {
  let response;
  try {
    response = await axios.post(notification.apiUrl, {
      number: phoneNumber,
      text: message,
      delay: Math.floor(Math.random() * 101) + 100
    }, {
      headers: { apikey: notification.apiKey, 'Content-Type': 'application/json' },
      timeout: 12000,
      maxRedirects: 0
    });
  } catch (error) {
    // Axios errors contain the gateway key, message and recipient.
    throw new NotificationError(error.response?.status);
  }

  const { status, data } = response;
  if (status !== 201 || typeof data?.key?.id !== 'string' || !data.key.id.trim() ||
      data.status === 'ERROR' || data.error) {
    throw new NotificationError(status);
  }
  log('info', 'notification_accepted', { provider: 'whatsapp' });
}

module.exports = {
  sendNotification,
  verifyWhatsAppNumber,
  PhoneVerificationError
};
