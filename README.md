
# هستهٔ بک‌اند نوبت‌یار (نسخهٔ ۰٫۱)

موتور رزرو بدون وابستگی بیرونی (Node 22+). اجرا و تست:

    npm test          # ۹۶ تست خودکار
    OWNER_PASSWORD='یک-رمز-قوی' npm run seed   # سالن نمونه + حساب مدیر (موبایل: OWNER_PHONE، پیش‌فرض 09121234567)
    npm start         # روی پورت ۳۰۰۰

صفحه‌ها (همان سرور): رزرو مشتری `/book/leila` — مدیریت نوبت با لینک پیامک `/m/ID?t=…` — پنل مدیر `/panel`.

## چه کاری انجام می‌دهد
خدمات و پرسنل، ساعت کاری و مرخصی، محاسبهٔ ساعت‌های خالی، ثبت/لغو/جابه‌جایی نوبت با توکن، جلوگیری از رزرو دوباره، نرمال‌سازی شمارهٔ موبایل (ارقام فارسی، ۰۹، +۹۸)، یادآوری ۲۴ و ۲ ساعت قبل، لینک واتساپ (wa.me).

## API
- GET  /api/b/:slug/info
- POST /api/auth/login {phone,password} · POST /api/auth/logout
- (با هدر Authorization: Bearer) GET /api/admin/me · /bookings?date= · /services · /staff · /customers ؛ POST /bookings · /bookings/:id/status · /services[/:id] · /staff[/:id]
- GET/POST /api/admin/categories {primary, extra:[…]} → دسته‌های کسب‌وکار: یک زیردستهٔ اصلی و حداکثر ۴ زیردستهٔ دیگر (کد قدیمی `category` همراه دستهٔ اصلی به‌روز می‌شود). `POST /api/admin/services/:id` حالا `catalogServiceId` (اتصال به خدمت مرجع؛ null = قطع) را هم می‌پذیرد.
- (ناظر، توکن /api/platform/login) GET /api/platform/catalog · POST /api/platform/catalog/categories[/:slug] · POST /api/platform/catalog/services[/:slug] → ساخت و ویرایش دسته‌ها و خدمات مرجع و هم‌معنی‌ها. چیزی پاک نمی‌شود (فقط `active`)، و slug بعد از ساخت عوض نمی‌شود. کد در `src/catalog-admin.js`، صفحه: تب «دسته‌ها» در `/platform`.
- GET  /api/b/:slug/services
- GET  /api/b/:slug/availability?service=ID&date=YYYY-MM-DD[&staff=ID]
- POST /api/b/:slug/bookings  {serviceId,start,name,phone,channel[,staffId]}
- GET  /api/bookings/:id?token=…
- POST /api/bookings/:id/cancel  {token}
- POST /api/bookings/:id/reschedule  {token,start}
- GET  /api/bookings/:id/preferences?token=… · POST {token, service?: bool, marketing?: bool} → `{service, marketing}`: انتخاب مشتری برای پیام‌های همان سالن. `service` = یادآوری و درخواست نظر (پیش‌فرض روشن)، `marketing` = تخفیف و خبر (پیش‌فرض خاموش). پیامک تأیید و لغو نوبت همیشه می‌رود. محدودیت: ۶۰ تغییر در ساعت برای هر IP (`limits.preferences`).
- GET  /api/catalog/categories[?lang=fa|en] → درخت دسته‌ها (۹ دستهٔ اصلی، زیردسته‌ها، تعداد خدمات مرجع، `businessCount` = مجموعه‌های قابل نمایش). داده در جدول‌های `categories`، `catalog_services`، `business_categories`؛ دادهٔ اولیه در `src/catalog-seed.js`. کارت‌های دستهٔ صفحهٔ اول از همین API ساخته می‌شوند.
- GET  /api/discover?category=… → slug دستهٔ اصلی (همهٔ زیردسته‌هایش)، slug زیردسته یا کد قدیمی (`hair` …؛ لینک‌های قدیمی کار می‌کنند). جواب `filter.category` و برای هر نتیجه `primaryCategory` را دارد.
- GET  /api/search?q=&category=&lat=&lng=&radius=|bbox=&date=&sort=relevance|distance|price|rating&page=&pageSize=(≤۵۰)&explain=1 → جست‌وجوی نسخهٔ ۲ (صفحهٔ اول از این استفاده می‌کند؛ `/api/discover` بدون تغییر ماند). متن از راه نام و هم‌معنی‌های خدمات مرجع فهمیده می‌شود («implant»، «کاشت دندان» → ایمپلنت دندان). امتیاز شفاف: ارتباط ۰٫۴۵، فاصله ۰٫۲، نوبت خالی نزدیک ۰٫۱۵، امتیاز بیزی (پیش‌فرض ۴ با وزن ۵) ۰٫۱۵، قیمت ثبت‌شده ۰٫۰۵؛ بخشی که معنا ندارد (بدون موقعیت → فاصله) حذف و بقیه دوباره وزن‌دهی می‌شوند. جواب: `{total, page, pageSize, center, filter, query:{q, matched}, results, sponsored:[]}`؛ هر نتیجه علاوه بر فیلدهای discover، `matchedServices` و `nextSlot {date,time,inDays}` (فقط‌خواندنی از `getAvailability`، برای ۳۰ نتیجهٔ اول، کش در حافظه ۶۰ ثانیه — پس ممکن است تا یک دقیقه قدیمی باشد) و با `explain=1` جزئیات امتیاز را دارد. کد در `src/search.js`؛ محدودیت نرخ مشترک با discover. پارامترهای فاز ۵: `city=` (شهر، با یکسان‌سازی املا) و `from=HH:MM&to=HH:MM` (بازهٔ ساعت برای «اولین نوبت خالی»).
- POST /api/search/understand {text, lang?: fa|en, near?: bool} → جست‌وجوی هوشمند و صوتی: یک جمله («فردا یه دندون‌پزشک نزدیکم برای ایمپلنت»، «Find a dentist near me for dental implants tomorrow») به `{lang, understood:{service, category, city, date, time, near, earliest, words}, confidence, search:{q, category, city, date, from, to, near}, clarify}` تبدیل می‌شود. `search` آمادهٔ فرستادن به `/api/search` است. اگر چیزی کم باشد، `clarify: {field, question, options:[{label, set}]}` فقط یک سؤال کوتاه می‌پرسد: کدام خدمت («ژل» ← لاک ژل یا فیلر)، چه خدمتی، یا کجا (نزدیک من، شهرهایی که چنین مجموعه‌ای دارند، همه‌جا). قاعده‌محور است (`src/understand.js` روی `assistant/nlu.js` و نام‌ها و هم‌معنی‌های کاتالوگ)، بدون مدل زبانی. متن ذخیره یا لاگ نمی‌شود. صدا هیچ‌وقت به سرور نمی‌رسد: میکروفون کادر جست‌وجو (`public/voice.js`) از تشخیص گفتار خود مرورگر استفاده می‌کند (فارسی یا انگلیسی، با همان رضایت یک‌باره‌ی دستیار). محدودیت نرخ مشترک با discover. دستیار هم حالا از `search` استفاده می‌کند.
- POST /api/assistant/message  {conversationId?, text? | action?, location?} → {conversationId, reply:[…]} (دستیار مشتری؛ پایین را ببینید)
- POST /api/b/:slug/bookings با هدر اختیاری `Idempotency-Key` (۸ تا ۱۰۰ نویسه) → تکرار همان درخواست همان جواب را برمی‌گرداند (هدر `idempotent-replay: true`)، نه نوبت دوم. همان کلید با بدنهٔ دیگر: ۴۲۲ `idempotency_key_reused`.
- (مدیر) POST /api/admin/bookings/:id/refund {reason?} → بازپرداخت کامل بیعانهٔ نوبتِ لغوشده، یک بار برای هر پرداخت · GET /api/admin/refunds · POST /api/admin/refunds/:id/done {gatewayRef?} (بازپرداخت دستی)
- (مدیر) GET /api/admin/approvals?status=pending|approved|rejected|expired|failed|all · POST /api/admin/approvals/:id/decide {decision: approve|reject} → صف تأیید اقدامات سطح ۳
- (مدیر) GET /api/admin/activity?before=&limit= → گزارش فعالیت Agentها، کلیدهای API و کارهای حساس
- (مدیر) GET/POST /api/admin/api-keys {name, scopes:[…]} · POST /api/admin/api-keys/:id/revoke → کلید فقط هنگام ساخت یک بار برگردانده می‌شود
- (کلید API، هدر Authorization: Bearer nyk_…) GET /api/agent/v1/tools · POST /api/agent/v1/tools/:name {input} [+ Idempotency-Key] → ابزارهای رجیستری بر اساس scope کلید. جزئیات در docs/m1-agent-core.md
- (MCP، M2) POST /mcp — JSON-RPC 2.0 روی Streamable HTTP (بدون SSE). بدون کلید: ابزارهای عمومی بازارچه (search_businesses، get_business، get_availability، propose_booking)؛ با کلید API: ابزارهای خواندنی و درخواست‌تأیید همان کسب‌وکار. GET /api/b/:slug/holds/:token → زمان نگه‌داشته‌شده برای صفحهٔ رزرو. جزئیات در docs/m2-mcp.md

## دستیار مشتری (نسخهٔ ۱، متنی)
بالای صفحهٔ اول (`/`) یک دستیار گفت‌وگومحور فارسی هست که نوبت می‌گیرد، نوبت‌های مشتری را نشان می‌دهد، جابه‌جا یا لغو می‌کند و به ساعت کاری، آدرس، قیمت و قوانین لغو جواب می‌دهد. کد در `src/assistant/` (`nlu.js` فهم متن، `engine.js` گفت‌وگو، `tools.js` ابزارها) و `public/assistant.js`.
- **بدون سرویس بیرونی در سرور:** فهم متن قاعده‌محور است و هیچ مدل زبانی یا سرویس صوتی به سرور وصل نیست.
- **صدا (آزمایشی، ۱۳ آذر ۱۴۰۵ تأیید شد):** میکروفون از تشخیص گفتار خود مرورگر (Web Speech API، `fa-IR`) استفاده می‌کند. پیش از اولین استفاده یک توضیح حریم خصوصی نشان می‌دهد. متن شنیده‌شده فقط در کادر پیام می‌آید و تا کاربر «ارسال» نزند فرستاده نمی‌شود. صدا به سرور نوبت‌یار نمی‌رسد و جایی ذخیره نمی‌شود. در کروم صدا را Google پردازش می‌کند و ممکن است از داخل ایران کار نکند؛ فایرفاکس این قابلیت را ندارد. در این حالت‌ها پیام روشن نشان داده می‌شود و نوشتن همیشه کار می‌کند. جواب پیام صوتی فقط وقتی بلند خوانده می‌شود که دستگاه صدای فارسی داشته باشد (`speechSynthesis`). برای نسخهٔ نهایی کاربران ایرانی، یک سرویس ایرانی (نویسا یا آوانگار) باید جداگانه بررسی و تأیید شود.
- **فقط ابزارهای کنترل‌شده:** دستیار SQL آزاد اجرا نمی‌کند. رزرو از همان مسیر صفحهٔ رزرو (`placeBooking` در `server.js`) می‌رود: بیعانه، درگاه و پیامک تأیید یکسان است.
- **هویت:** دیدن یا تغییر نوبت فقط بعد از تأیید شماره با کد پیامکی (همان `/api/otp/*`). شماره‌ای که تایپ شود مدرک نیست. هر شماره فقط نوبت‌های خودش را می‌بیند.
- **تأیید صریح:** ثبت، جابه‌جایی و لغو فقط با دکمهٔ «تأیید» روی کارت انجام می‌شود؛ «بله»ی تایپی هیچ کاری نمی‌کند. هر تأییدیه یک‌بارمصرف است، ۵ دقیقه اعتبار دارد و به همان گفت‌وگو بسته است. تکرار تأیید، نتیجهٔ قبلی را برمی‌گرداند و دوباره رزرو نمی‌کند.
- **صداقت:** با بیعانه، دستیار می‌گوید «وقت نگه داشته شد» و لینک درگاه را می‌دهد؛ «نوبت ثبت شد» را فقط وقتی می‌گوید که سرور تأیید کرده باشد.
- **ثبت فعالیت:** جدول `assistant_events` (فهم پیام، ابزار، نتیجه). متن پیام و صدا ذخیره نمی‌شود و شماره فقط با ۴ رقم آخر.
- **محدودیت:** ۴۰ پیام در دقیقه برای هر IP (`limits.assistant`). حالت گفت‌وگو ۳۰ دقیقه در جدول `conversations` می‌ماند و با ری‌استارت پاک نمی‌شود. متن پیام، شماره، نام، موقعیت و مدرک تأیید شماره در آن جدول نوشته نمی‌شود و فقط در حافظه است؛ پس بعد از ری‌استارت شماره دوباره تأیید می‌شود.
- **قطع پیام‌ها:** پیامی که فقط «لغو۱۱»، «توقف»، «لغو پیامک» یا STOP باشد، بعد از تأیید شماره، یادآوری و تبلیغ همهٔ سالن‌های آن شماره را قطع می‌کند؛ «شروع پیامک» یا START فقط یادآوری‌ها را برمی‌گرداند. پاسخ به خود پیامک هنوز پردازش نمی‌شود (دریافت پیامک وصل نیست).

## پیامک واقعی (کاوه‌نگار)
پیامک واقعی فقط وقتی فرستاده می‌شود که `KAVENEGAR_API_KEY` و `SMS_LIVE=1` هر دو تنظیم شده باشند. `KAVENEGAR_SENDER` شمارهٔ خط ارسال است و `SMS_ALLOWLIST` در دورهٔ تست ارسال را به چند شماره محدود می‌کند. این بخش با ارسال واقعی روی گوشی آزمایش شده است (خط 2000660110، ۴ دسامبر ۲۰۲۶). بدون این تنظیمات، پیام‌ها فقط در جدول notifications ثبت می‌شوند و کدهای OTP در لاگ سرور چاپ می‌شوند. در این حالت (و برای شماره‌های بیرون از `SMS_ALLOWLIST`) جواب `/api/otp/request` شامل `devNotSent: true` است و صفحه‌ها به‌جای «پیامک شد» می‌نویسند «حالت آزمایشی: پیامکی ارسال نشد، کد در لاگ سرور است». با پیامک واقعی و بدون فهرست مجاز، این علامت هرگز فرستاده نمی‌شود.

## راه‌اندازی روی سرور
Docker، HTTPS خودکار با Caddy و پشتیبان‌گیری روزانه: [DEPLOY.md](DEPLOY.md).

## بیعانه و درگاه زرین‌پال
- در پنل، تب «بیعانه»، درصد بیعانه را بزنید (۰ یعنی خاموش). مبلغ به نزدیک‌ترین هزار تومان گرد می‌شود.
- مشتری که رزرو می‌کند به صفحهٔ زرین‌پال می‌رود. تا پرداخت نشود نوبت «منتظر بیعانه» است و ساعتش ۱۵ دقیقه نگه داشته می‌شود؛ بعد آزاد می‌شود. پیامک تأیید و یادآوری‌ها فقط بعد از پرداخت می‌روند.
- مبلغ تأیید (verify) همیشه همان مبلغِ ذخیره‌شده هنگام ساخت پرداخت است، نه چیزی که از مرورگر بیاید.
- راه‌اندازی: فایل `payment-settings.example.bat` را به `payment-settings.bat` کپی کنید و مرچنت‌کد (۳۶ حرفی) را بگذارید. اول `ZARINPAL_SANDBOX=1` را امتحان کنید.
- `BASE_URL` باید آدرس عمومی و https سرور باشد (روی کامپیوتر خانه کار نمی‌کند؛ زرین‌پال باید بتواند مشتری را برگرداند). اینجا کدِ درگاه فقط با شبیه‌ساز تست شده و روی درگاه واقعی آزمایش نشده است.
- بدون مرچنت‌کد و با بیعانهٔ بیشتر از صفر، رزرو آنلاین خطای ۵۰۳ می‌دهد (بیعانه بی‌صدا نادیده گرفته نمی‌شود). برای آزمایش محلی: `PAYMENT_MODE=mock` (فقط توسعه، هرگز روی سرور واقعی).
- هنوز نیست: بازپرداخت خودکار هنگام لغو، گزارش پرداخت‌ها در پنل، پرداخت چندمرحله‌ای.

## هنوز نیست (عمداً)
- ارسال واقعی در پیام‌رسان‌ها: آداپتورهای بله/ایتا/تلگرام فقط در جدول notifications ثبت می‌کنند (src/channels/index.js). با گرفتن حساب، همان‌جا جایگزین می‌شوند.
- فراموشی رمز و چندشعبه. (ورود با کد پیامکی و HTTPS با Caddy اکنون ساخته شده‌اند.)
- پنل ادمین زیبای قبلی (admin.html) همچنان نمونهٔ نمایشی است؛ `/panel` پنل واقعی و ساده‌تر متصل به API است.
- محدودیت نرخ ورود در حافظه است (برای چند سرور باید Redis شود).
- PostgreSQL: تست‌ها روی SQLite انجام شده؛ طرح جدول‌ها قابل انتقال است ولی نسخهٔ Postgres هنوز نوشته و آزمایش نشده است (برای قفل رزرو از exclusion constraint استفاده می‌شود).

# nobatyar-platform
AI-powered smart booking and reservation platform

# Nobatyar Platform

AI-Powered Smart Booking and Reservation Platform.

## Vision
Building an intelligent booking ecosystem connecting customers, service providers, businesses, and AI agents.

## Core Features
- Smart appointment booking
- Business discovery and nearby search
- Online payments
- AI-powered customer support
- WhatsApp and Instagram integration
- Multi-agent architecture
- MCP and Skills integration

## AI Architecture
- AI Orchestrator
- Product Agent
- Backend Agent
- Frontend Agent
- QA Agent
- Security and DevOps Agent

## Technology Strategy
- Modular architecture
- API-first development
- MCP servers
- Reusable AI Skills
- GitHub open-source integrations

## Repository Structure
- apps/
- agents/
- skills/
- mcp-servers/
- connectors/
- workflows/
- docs/
- tests/

## Project Status
Initial repository setup.

