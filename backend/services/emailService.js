const nodemailer = require('nodemailer');
const { Resend } = require('resend');
require('dotenv').config();

const ADMIN_URL = process.env.ADMIN_PORTAL_URL || 'https://admin.zlatnabritva.com';
const DEFAULT_RECIPIENT = process.env.NOTIFICATION_EMAIL || 'jusufovicmgmt@gmail.com';
const EMAIL_FROM = process.env.EMAIL_FROM || 'Zlatna Britva <onboarding@resend.dev>';

function formatDateBs(isoDate) {
  if (!isoDate) return '';
  const dateStr = typeof isoDate === 'string' ? isoDate.slice(0, 10) : isoDate.toISOString().slice(0, 10);
  const [y, m, d] = dateStr.split('-');
  return `${d}.${m}.${y}.`;
}

function formatTimeBs(timeStr) {
  if (!timeStr) return '';
  return String(timeStr).slice(0, 5) + ' h';
}

function buildHtmlTemplate({ title, subtitle, badgeText, badgeColor, details, ctaText, ctaUrl, footerNote }) {
  const rowsHtml = details
    .map(
      (item) => `
      <tr>
        <td style="padding: 10px 0; border-bottom: 1px solid #262626; color: #9CA3AF; font-size: 13px;">${item.label}</td>
        <td style="padding: 10px 0; border-bottom: 1px solid #262626; color: #FFFFFF; font-size: 14px; font-weight: 600; text-align: right;">${item.value}</td>
      </tr>`
    )
    .join('');

  return `
  <!DOCTYPE html>
  <html lang="bs">
  <head><meta charset="UTF-8" /></head>
  <body style="margin:0; padding:0; background-color:#080808; font-family: Arial, Helvetica, sans-serif; color:#FFFFFF;">
    <table width="100%" cellpadding="0" cellspacing="0" style="background-color:#080808; padding: 32px 16px;">
      <tr>
        <td align="center">
          <table width="100%" style="max-width: 560px; background-color:#121212; border: 1px solid #262626; border-radius: 6px; overflow: hidden;">
            <tr>
              <td style="padding: 28px 32px; border-bottom: 1px solid #262626; text-align: center;">
                <p style="margin:0; font-size: 20px; letter-spacing: 4px; font-weight: bold; color: #C6A04A;">ZLATNA BRITVA</p>
                <p style="margin:6px 0 0; font-size: 11px; letter-spacing: 2px; color: #9CA3AF; text-transform: uppercase;">Barber Shop Živinice</p>
              </td>
            </tr>
            <tr>
              <td style="padding: 32px;">
                <div style="display:inline-block; padding: 5px 12px; border-radius: 4px; background-color: ${badgeColor}22; border: 1px solid ${badgeColor}; color: ${badgeColor}; font-size: 11px; font-weight: bold; letter-spacing: 1px; text-transform: uppercase; margin-bottom: 16px;">
                  ${badgeText}
                </div>
                <h1 style="margin: 0 0 8px; font-size: 22px; color: #FFFFFF;">${title}</h1>
                <p style="margin: 0 0 24px; font-size: 14px; color: #9CA3AF; line-height: 1.5;">${subtitle}</p>
                
                <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom: 24px;">
                  ${rowsHtml}
                </table>

                ${
                  ctaUrl
                    ? `<div style="text-align: center; margin-top: 28px;">
                        <a href="${ctaUrl}" style="display:inline-block; padding: 14px 28px; background-color:#C6A04A; color:#080808; text-decoration:none; font-weight:bold; font-size:12px; letter-spacing:1.5px; text-transform:uppercase; border-radius:4px;">
                          ${ctaText}
                        </a>
                      </div>`
                    : ''
                }
              </td>
            </tr>
            <tr>
              <td style="padding: 20px 32px; background-color:#0c0c0c; border-top: 1px solid #262626; text-align: center; font-size: 12px; color: #6B7280;">
                ${footerNote || 'Zlatna Britva • Živinice, Druga ulica • +387 60 315 4620'}
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
  </html>`;
}

async function dispatchEmail({ to, subject, html }) {
  const provider = (process.env.EMAIL_PROVIDER || 'none').toLowerCase();

  if (provider === 'resend' && process.env.RESEND_API_KEY) {
    const resend = new Resend(process.env.RESEND_API_KEY);
    const { error } = await resend.emails.send({
      from: EMAIL_FROM,
      to: Array.isArray(to) ? to : [to],
      subject,
      html
    });
    if (error) {
      console.error('Resend greška pri slanju emaila:', error);
      return false;
    }
    return true;
  }

  if (provider === 'smtp' && process.env.SMTP_USER && process.env.SMTP_PASS) {
    const transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST || 'smtp.gmail.com',
      port: Number(process.env.SMTP_PORT || 465),
      secure: Number(process.env.SMTP_PORT || 465) === 465,
      auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS
      }
    });

    await transporter.sendMail({
      from: EMAIL_FROM,
      to,
      subject,
      html
    });
    return true;
  }

  console.warn(`[EMAIL UPOZORENJE] Email servis nije konfigurisan (EMAIL_PROVIDER=${provider}). Poruka za ${to}: ${subject}`);
  return false;
}

module.exports = {
  async sendNewBookingAdminNotification(booking, recipientEmail = DEFAULT_RECIPIENT) {
    const html = buildHtmlTemplate({
      badgeText: 'Novi zahtjev • Na čekanju',
      badgeColor: '#C6A04A',
      title: 'Novi zahtjev za rezervaciju',
      subtitle: 'Klijent je poslao novi zahtjev za termin putem web stranice Zlatna Britva. Potrebna je potvrda u administratorskom portalu.',
      details: [
        { label: 'Ime i prezime klijenta', value: booking.client_name },
        { label: 'Broj telefona', value: booking.client_phone },
        { label: 'Datum rezervacije', value: formatDateBs(booking.booking_date) },
        { label: 'Vrijeme rezervacije', value: formatTimeBs(booking.booking_time) },
        { label: 'Status', value: 'Na čekanju potvrde' }
      ],
      ctaText: 'Otvori Admin Portal',
      ctaUrl: `${ADMIN_URL}`
    });

    return dispatchEmail({
      to: recipientEmail,
      subject: `Zlatna Britva: Novi zahtjev za termin (${booking.client_name} - ${formatDateBs(booking.booking_date)} ${formatTimeBs(booking.booking_time)})`,
      html
    });
  },

  async sendBookingStatusAdminNotification(booking, actionType, recipientEmail = DEFAULT_RECIPIENT) {
    const map = {
      potvrdjena: {
        badgeText: 'Potvrđeno',
        badgeColor: '#10B981',
        title: 'Rezervacija je potvrđena',
        subtitle: 'Termin je označen kao zauzet na javnoj web stranici.'
      },
      otkazana: {
        badgeText: 'Otkazano',
        badgeColor: '#EF4444',
        title: 'Rezervacija je otkazana',
        subtitle: 'Termin je automatski oslobođen na javnoj web stranici.'
      },
      promijenjena: {
        badgeText: 'Izmjena termina',
        badgeColor: '#F59E0B',
        title: 'Termin rezervacije je promijenjen',
        subtitle: 'Datum ili vrijeme rezervacije su ažurirani u sistemu.'
      }
    };

    const meta = map[actionType] || map.promijenjena;
    const html = buildHtmlTemplate({
      badgeText: meta.badgeText,
      badgeColor: meta.badgeColor,
      title: meta.title,
      subtitle: meta.subtitle,
      details: [
        { label: 'Klijent', value: booking.client_name },
        { label: 'Telefon', value: booking.client_phone },
        { label: 'Datum', value: formatDateBs(booking.booking_date) },
        { label: 'Vrijeme', value: formatTimeBs(booking.booking_time) }
      ],
      ctaText: 'Pregledaj u Admin Portalu',
      ctaUrl: `${ADMIN_URL}`
    });

    return dispatchEmail({
      to: recipientEmail,
      subject: `Zlatna Britva: ${meta.title} (${booking.client_name})`,
      html
    });
  },

  async sendClientBookingConfirmation(booking) {
    if (!booking.client_email) return false;

    const html = buildHtmlTemplate({
      badgeText: 'Termin potvrđen',
      badgeColor: '#10B981',
      title: 'Vaš termin je potvrđen!',
      subtitle: `Poštovani ${booking.client_name}, vaša rezervacija u salonu Zlatna Britva je uspješno potvrđena. Radujemo se vašem dolasku!`,
      details: [
        { label: 'Datum termina', value: formatDateBs(booking.booking_date) },
        { label: 'Vrijeme termina', value: formatTimeBs(booking.booking_time) },
        { label: 'Lokacija', value: 'Živinice, Druga ulica (preko puta II OŠ)' },
        { label: 'Kontakt salon', value: '+387 60 315 4620' }
      ],
      footerNote: 'Ukoliko niste u mogućnosti doći, molimo vas da nas blagovremeno obavijestite pozivom na +387 60 315 4620.'
    });

    return dispatchEmail({
      to: booking.client_email,
      subject: `Potvrda termina - Zlatna Britva (${formatDateBs(booking.booking_date)} u ${formatTimeBs(booking.booking_time)})`,
      html
    });
  }
};
