# راه‌اندازی نوبت‌یار روی سرور (Docker + HTTPS)

این راهنما نوبت‌یار را روی یک سرور لینوکسی با دامنهٔ واقعی و گواهی HTTPS خودکار بالا می‌آورد.

## چه چیزهایی لازم است

- یک سرور مجازی لینوکسی (Ubuntu 22.04 یا 24.04)، با حداقل ۱ هسته و ۱ گیگابایت رم
- یک دامنه، مثلاً `nobatyar.ir`
- رکورد A دامنه که به IP سرور اشاره کند
- پورت‌های ۸۰ و ۴۴۳ سرور باز باشند
- Docker و Docker Compose روی سرور

## ساختار

```
اینترنت ──https──> Caddy (پورت 80/443، گواهی خودکار) ──> app (Node، پورت 3000 فقط داخلی) ──> /data/nobatyar.db
```

- **Caddy** گواهی را از Let's Encrypt (و در صورت خطا از ZeroSSL) می‌گیرد و خودش تمدید می‌کند. http را هم به https هدایت می‌کند.
- **app** پورت عمومی ندارد. به همین دلیل `TRUST_PROXY=1` امن است و محدودیت درخواست‌ها بر اساس IP واقعی کاربر اعمال می‌شود، نه IP خود Caddy.
- پایگاه داده و پشتیبان‌ها در volume به نام `app_data` می‌مانند و با به‌روزرسانی برنامه پاک نمی‌شوند.

## ۱. نصب Docker روی سرور

```bash
curl -fsSL https://get.docker.com | sh
```

اگر Docker Hub از سرور در دسترس نیست (در سرورهای ایران رایج است)، یک registry mirror تنظیم کنید. نشانی mirror را از ارائه‌دهندهٔ سرور بگیرید و پیش از استفاده بررسی کنید که کار می‌کند:

```bash
sudo mkdir -p /etc/docker
echo '{ "registry-mirrors": ["https://<mirror-address>"] }' | sudo tee /etc/docker/daemon.json
sudo systemctl restart docker
```

## ۲. کپی برنامه و تنظیمات

پوشهٔ پروژه را بدون `nobatyar.db` و `.env` محلی به سرور ببرید. سپس روی سرور:

```bash
cd nobatyar-backend
cp .env.example .env
nano .env
```

حداقل این‌ها را در `.env` پر کنید:

```
DOMAIN=nobatyar.ir
REPORT_SALT=<یک رشتهٔ تصادفی بلند>
NESHAN_MAP_KEY=...
KAVENEGAR_API_KEY=...
KAVENEGAR_SENDER=2000660110
SMS_LIVE=1
SMS_ALLOWLIST=
```

- `BASE_URL` و `TRUST_PROXY` را خود docker-compose تنظیم می‌کند و لازم نیست آن‌ها را بنویسید.
- `REPORT_SALT` را با این دستور بسازید: `openssl rand -hex 32`
- اگر کلید نشان محدود به دامنه است، دامنهٔ جدید را در پنل نشان اضافه کنید.
- کلید کاوه‌نگار را به IP سرور محدود کنید.

## ۳. اجرا

```bash
docker compose up -d --build
docker compose logs -f app
```

در لاگ باید این خطوط را ببینید:

- `Proxy : client IP taken from X-Forwarded-For`
- `Backup : daily into /data/backups`
- `Nobatyar API on :3000`

چند ثانیه بعد `https://nobatyar.ir` با گواهی معتبر باز می‌شود. اگر نشد، `docker compose logs caddy` را ببینید. رایج‌ترین علت‌ها این‌هاست: رکورد DNS هنوز منتشر نشده، یا پورت ۸۰ بسته است.

## ۴. ساخت حساب‌ها

```bash
docker compose exec app node --disable-warning=ExperimentalWarning src/platform.js   # مدیر پلتفرم
docker compose exec app node --disable-warning=ExperimentalWarning src/seed.js       # فقط برای سرور آزمایشی
```

`seed` شماره‌های نمونه می‌سازد. روی سرور واقعی با `SMS_ALLOWLIST` خالی اجرایش نکنید.

## ۵. پشتیبان‌گیری

- **خودکار:** برنامه هنگام شروع و پس از آن هر ۲۴ ساعت یک نسخهٔ سالم از پایگاه داده می‌گیرد (با `VACUUM INTO`، بدون توقف سرویس). مسیر ذخیره `/data/backups` است و ۱۴ نسخهٔ آخر نگه داشته می‌شود (`BACKUP_KEEP`).
- **دستی:** `docker compose exec app node src/backup.js`
- **انتقال به بیرون از سرور:** پشتیبانی که روی همان دیسک بماند، در برابر خرابی دیسک کمکی نمی‌کند. یک کپی را بیرون از سرور نگه دارید:

```bash
docker compose cp app:/data/backups ./backups-$(date +%F)
```

- **بازگردانی:**

```bash
docker compose stop app
docker compose cp ./backups-2026-12-04/nobatyar-20261204-030000.db app:/data/nobatyar.db
docker compose run --rm --user root app chown node:node /data/nobatyar.db
docker compose start app
```

## ۶. به‌روزرسانی برنامه

```bash
docker compose up -d --build app
```

- `docker stop` سیگنال SIGTERM می‌فرستد. برنامه درخواست‌های در جریان را تمام می‌کند و پایگاه داده را درست می‌بندد.
- حداکثر زمان انتظار ۱۰ ثانیه است.
- مهاجرت جدول‌ها در شروع برنامه خودکار انجام می‌شود.

## ۷. پیش از باز کردن به روی مشتریان

- [ ] `https://` با قفل سبز باز می‌شود و `http://` به https می‌رود
- [ ] `https://DOMAIN/api/health` پاسخ `{"ok":true}` می‌دهد
- [ ] کد OTP روی گوشی می‌رسد، و در کروم اندروید خودکار پر می‌شود (فقط روی https کار می‌کند)
- [ ] پرداخت آزمایشی sandbox زرین‌پال با نشانی بازگشت https انجام می‌شود
- [ ] یک پشتیبان بیرون از سرور کپی و یک بار بازگردانی آزمایش شده است
- [ ] `SMS_ALLOWLIST` خالی است و پایگاه داده شمارهٔ نمونه ندارد
- [ ] `REPORT_SALT` و `OTP_PEPPER` مقدار تصادفی بلند دارند (`openssl rand -hex 32`) و در لاگ شروع برنامه هیچ خط `Warning  : REPORT_SALT` دیده نمی‌شود

## محدودیت‌های فعلی

- **SQLite روی یک سرور:** برای یک نمونه کافی است. برای چند سرور یا بار زیاد، PostgreSQL در نقشهٔ راه است.
- **محدودکننده‌ها در حافظه:** با راه‌اندازی دوباره صفر می‌شوند.
