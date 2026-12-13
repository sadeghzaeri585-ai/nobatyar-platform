@echo off
rem Copy this file to "payment-settings.bat". Zarinpal merchant id: 36 characters from your Zarinpal panel. Never share this file.
set ZARINPAL_MERCHANT_ID=PUT-YOUR-MERCHANT-ID-HERE
rem Use 1 to try the sandbox first, then 0 for real money.
set ZARINPAL_SANDBOX=1
rem Public https address of your server. Zarinpal sends the customer back here after paying.
set BASE_URL=https://your-domain.ir
