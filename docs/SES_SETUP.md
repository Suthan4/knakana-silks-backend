# Amazon SES setup for Kankana Silks

This backend sends application emails through Amazon SES in **Asia Pacific (Mumbai), ap-south-1**. SES uses its own optional credential pair (`SES_AWS_ACCESS_KEY_ID` and `SES_AWS_SECRET_ACCESS_KEY`) independently of the S3 credentials (`AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`). If the SES-specific pair is omitted, the AWS SDK default credential provider chain is used (for example, an EC2 instance role).

## 1. Environment

The shared email transport supports two providers. Set `EMAIL_PROVIDER` explicitly per deployment:

- QA: `EMAIL_PROVIDER=nodemailer` and configure the SMTP variables below.
- Production: `EMAIL_PROVIDER=ses`. To use separate IAM-user keys, set both `SES_AWS_ACCESS_KEY_ID` and `SES_AWS_SECRET_ACCESS_KEY` from a dedicated least-privilege `ses-mailer-user`; this does not change the S3 credentials. Alternatively, omit both SES-specific variables and use an EC2 IAM role.

For QA SMTP, configure `SMTP_HOST`, `SMTP_PORT` (usually `587`), `SMTP_SECURE` (`false` for STARTTLS on 587, `true` for implicit TLS on 465), `SMTP_USER`, `SMTP_PASS`, and `SMTP_FROM_EMAIL`. Keep SMTP credentials only in the QA server environment/secrets, never in Git. Nodemailer is only selected when explicitly configured or when `APP_ENV=qa`.

Copy the relevant values from `.env.ses.example` into the backend environment:

- `AWS_SES_REGION=ap-south-1`
- `SES_FROM_EMAIL=notifications@kankanasilks.com`
- `SES_NOTIFICATIONS_FROM=notifications@kankanasilks.com`
- `SES_NO_REPLY_FROM=no-reply@kankanasilks.com`
- `SES_NEWSLETTER_FROM=newsletter@kankanasilks.com`
- `SES_REPLY_TO_EMAIL=support@kankanasilks.com`
- `ADMIN_EMAIL=admin@kankanasilks.com`
- `SES_CONFIGURATION_SET` is optional. Leave it unset until a configuration set has been created in SES.

All From addresses must use an SES-verified identity. The verified `kankanasilks.com` domain identity authorizes sender addresses under that domain; individual mailboxes do not need separate SES identities.

## 2. AWS permissions

For a dedicated SES IAM user, grant only SES sending permission for the verified domain identity. Use its access key only for the SES client through the `SES_AWS_*` variables. Do not use `admin-service` credentials with `AdministratorAccess`. Replace `ACCOUNT_ID` with the AWS account ID:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["ses:SendEmail"],
      "Resource": "arn:aws:ses:ap-south-1:ACCOUNT_ID:identity/kankanasilks.com"
    }
  ]
}
```

If you choose the EC2-role option instead, the AWS SDK obtains temporary credentials from the instance role. Never commit any access keys or secret keys to source control.

## 3. SES account settings

Before sending to real customers:

1. Confirm the domain identity is verified in SES in Mumbai.
2. Confirm DKIM is enabled and DNS records are published.
3. Request production access if the account is still in the SES sandbox.
4. Verify the From addresses/domain align with the SES identity.
5. Optionally create a configuration set and set `SES_CONFIGURATION_SET`.

SNS is not required to send messages. SNS event handling (bounce/complaint/delivery processing) is a separate follow-up integration and is not part of this SES transport change.

## 4. Email routing

- Order and notification emails use the shared email transport and follow `EMAIL_PROVIDER`.
- Password-reset emails, OTP emails, and newsletter notification/welcome emails use the same transport.
- The existing PostgreSQL-backed email job worker and retry behavior are retained.
- `admin@kankanasilks.com` receives newsletter subscription alerts and any existing admin notifications already routed by application workflows.
- `support@kankanasilks.com` is the default Reply-To address.

This transport migration does not invent new order lifecycle notifications. It preserves the notification calls already present in the backend.

## 5. Zoho credential rotation

The old auth email service had a Zoho app password hardcoded in Git history. The code no longer uses that credential, but a code change cannot revoke a secret that was previously committed. Revoke the exposed Zoho app password in Zoho Mail and generate a new one only if another application still needs Zoho SMTP. Do not reuse the exposed password.

## 6. Email OTP storage and Redis fallback

- Set `OTP_HASH_SECRET` to a long, random, stable secret in QA and production. If omitted, the OTP HMAC currently falls back to `JWT_ACCESS_SECRET`.
- Redis is the primary OTP store. PostgreSQL stores only an HMAC-SHA256 digest, five-minute expiry, 60-second resend cooldown, attempt counter, and consumed timestamp as a fallback/shadow record.
- If Redis is unavailable, OTP issuance and verification use PostgreSQL. If both stores are unavailable, the API fails closed and does not send or accept an unstored/unverifiable code.
- Incorrect codes count toward the five-attempt limit in either path. Challenges are single-use and expire after five minutes. Expired database records are cleaned opportunistically during new OTP issuance.
- Apply the new `20261129090000_add_email_otp_challenges` migration through the normal `prisma migrate deploy` deployment step before testing database fallback.

## 7. Verification

Run locally or in CI:

```bash
npm ci
npx prisma generate
npm run build
npm test
```

Then perform a controlled test email using the configured From address. Confirm delivery in the recipient inbox and verify that SES shows the send/delivery event in its metrics.

Live delivery cannot be verified by the repository build alone; it requires valid AWS IAM permissions, SES production access, and a verified sending identity in the target AWS account/region.
