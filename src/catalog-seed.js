// Starting taxonomy for the marketplace: main category → subcategory → catalog service.
// Inserted once by migrate() (INSERT OR IGNORE by slug): later edits made by platform admins are never overwritten,
// and removing an entry here does not delete it from a database. Approved: Blueprint tab «پیشنهاد: کشف خدمات و جست‌وجوی هوشمند».
//
// Main:    [slug, name_fa, name_en, icon, regulated, subcategories]
// Sub:     [slug, name_fa, name_en, legacy_code | null, regulated | null (null = same as main), services]
// Service: [slug, name_fa, name_en, synonyms_fa, synonyms_en]   synonyms: '|'-separated, used by search and voice later
// legacy_code links the 7 codes stored in businesses.category before this taxonomy existed.

export const CATALOG = [
  ['beauty', 'زیبایی و مراقبت فردی', 'Beauty & Personal Care', 'scissors', 0, [
    ['hair-salon', 'آرایشگاه زنانه', 'Hair Salon', 'hair', null, [
      ['haircut', 'کوتاهی مو', 'Haircut', 'کوتاهی|کوتاه کردن مو|اصلاح مو', 'hair cut|trim'],
      ['hair-coloring', 'رنگ مو', 'Hair Coloring', 'رنگ کردن مو|رنگ', 'hair color|hair dye'],
      ['highlights', 'هایلایت و لایت', 'Highlights', 'هایلایت|لایت|مش', 'highlights|balayage'],
      ['blow-dry', 'براشینگ', 'Blow Dry', 'سشوار|براشینگ', 'blowout|blow dry'],
      ['keratin', 'کراتینه', 'Keratin Treatment', 'کراتین|صاف کردن مو', 'keratin|hair straightening'],
    ]],
    ['barbershop', 'آرایشگاه مردانه', 'Barbershop', 'barber', null, [
      ['mens-haircut', 'اصلاح سر', "Men's Haircut", 'اصلاح|کوتاهی مردانه|اصلاح مو مردانه', "men's haircut|fade"],
      ['beard-trim', 'اصلاح ریش', 'Beard Trim', 'ریش|اصلاح صورت|خط ریش', 'beard|shave'],
      ['beard-coloring', 'رنگ ریش', 'Beard Coloring', 'رنگ ریش', 'beard color'],
    ]],
    ['nails', 'ناخن', 'Nails', 'nails', null, [
      ['manicure', 'مانیکور', 'Manicure', 'مانیکور دست|ناخن دست', 'manicure'],
      ['gel-polish', 'لاک ژل', 'Gel Polish', 'ژلیش|ژل|مانیکور ژل', 'gel nails|gel polish'],
      ['nail-extension', 'کاشت ناخن', 'Nail Extensions', 'کاشت|پودر|ناخن مصنوعی', 'acrylic nails|nail extensions'],
      ['pedicure', 'پدیکور', 'Pedicure', 'پدیکور پا|ناخن پا', 'pedicure'],
    ]],
    ['skin-care', 'مراقبت پوست (غیرپزشکی)', 'Skin Care', 'skin', null, [
      ['facial', 'فیشیال و پاکسازی', 'Facial', 'فیشیال|پاکسازی پوست|پاکسازی', 'facial|skin cleansing'],
      ['microneedling', 'میکرونیدلینگ', 'Microneedling', 'میکرونیدل|درماپن', 'microneedling|dermapen'],
    ]],
    ['brows-lashes', 'ابرو و مژه', 'Brows & Lashes', null, null, [
      ['brow-shaping', 'اصلاح و فرم ابرو', 'Brow Shaping', 'ابرو|بند انداختن|فرم ابرو', 'eyebrow|brow shaping'],
      ['lash-extension', 'اکستنشن مژه', 'Lash Extensions', 'کاشت مژه|مژه', 'eyelash extensions|lashes'],
      ['lash-lift', 'لیفت مژه', 'Lash Lift', 'لیفت|فر مژه', 'lash lift'],
    ]],
    ['waxing', 'اپیلاسیون و وکس', 'Waxing', null, null, [
      ['body-waxing', 'وکس بدن', 'Body Waxing', 'وکس|اپیلاسیون|موم', 'waxing'],
    ]],
    ['makeup', 'میکاپ و آرایش', 'Makeup', null, null, [
      ['makeup', 'میکاپ', 'Makeup', 'آرایش|گریم|میکاپ عروس', 'makeup|bridal makeup'],
    ]],
  ]],
  ['medical', 'پزشکی و سلامت', 'Medical & Healthcare', 'stethoscope', 1, [
    ['aesthetic-clinic', 'کلینیک زیبایی پزشکی', 'Aesthetic Clinic', 'clinic', null, [
      ['laser-hair-removal', 'لیزر موهای زائد', 'Laser Hair Removal', 'لیزر|لیزر مو', 'laser hair removal|laser'],
      ['mesotherapy', 'مزوتراپی', 'Mesotherapy', 'مزو', 'mesotherapy'],
      ['botox', 'بوتاکس', 'Botox', 'بوتاکس|تزریق بوتاکس', 'botox'],
      ['filler', 'تزریق ژل (فیلر)', 'Dermal Filler', 'فیلر|ژل|تزریق ژل', 'filler|dermal filler'],
    ]],
    ['dermatology', 'پوست و مو', 'Dermatology', null, null, [
      ['dermatology-visit', 'ویزیت متخصص پوست', 'Dermatologist Visit', 'متخصص پوست|پوست و مو|درماتولوژیست', 'dermatologist'],
    ]],
    ['general-practice', 'پزشک عمومی', 'General Practice', null, null, [
      ['gp-visit', 'ویزیت پزشک عمومی', 'GP Visit', 'دکتر عمومی|پزشک عمومی|ویزیت', 'doctor|gp|general practitioner'],
    ]],
    ['gynecology', 'زنان و زایمان', 'Gynecology', null, null, [
      ['gynecology-visit', 'ویزیت متخصص زنان', 'Gynecologist Visit', 'متخصص زنان|زنان و زایمان', 'gynecologist|obgyn'],
    ]],
    ['pediatrics', 'کودکان', 'Pediatrics', null, null, [
      ['pediatric-visit', 'ویزیت متخصص کودکان', 'Pediatrician Visit', 'متخصص اطفال|دکتر بچه|کودکان', 'pediatrician'],
    ]],
    ['nutrition', 'تغذیه و رژیم درمانی', 'Nutrition', null, null, [
      ['nutrition-consult', 'مشاوره تغذیه', 'Nutrition Consultation', 'رژیم|متخصص تغذیه|کاهش وزن', 'nutritionist|dietitian|diet'],
    ]],
    ['ophthalmology', 'چشم‌پزشکی', 'Ophthalmology', null, null, [
      ['eye-exam', 'معاینه چشم', 'Eye Exam', 'چشم پزشک|بینایی سنجی|معاینه چشم', 'eye exam|ophthalmologist|optometrist'],
    ]],
  ]],
  ['dental', 'دندان‌پزشکی', 'Dental Care', 'tooth', 1, [
    ['general-dentistry', 'دندان‌پزشکی عمومی', 'General Dentistry', 'dental', null, [
      ['dental-checkup', 'معاینه دندان', 'Dental Checkup', 'چکاپ دندان|معاینه|دندانپزشک', 'dental checkup|dentist'],
      ['scaling', 'جرم‌گیری', 'Scaling & Cleaning', 'جرم گیری|بروساژ|تمیز کردن دندان', 'scaling|teeth cleaning'],
      ['filling', 'ترمیم و پرکردن دندان', 'Filling', 'پر کردن|ترمیم|کامپوزیت', 'filling|cavity'],
      ['root-canal', 'عصب‌کشی', 'Root Canal', 'عصب کشی|درمان ریشه', 'root canal'],
    ]],
    ['implants', 'ایمپلنت', 'Dental Implants', null, null, [
      ['dental-implant', 'ایمپلنت دندان', 'Dental Implant', 'ایمپلنت|کاشت دندان', 'dental implant|implant|implants'],
    ]],
    ['orthodontics', 'ارتودنسی', 'Orthodontics', null, null, [
      ['orthodontic-consult', 'مشاوره ارتودنسی', 'Orthodontic Consultation', 'ارتودنسی|سیم دندان|براکت', 'orthodontics|braces'],
    ]],
    ['cosmetic-dentistry', 'زیبایی دندان', 'Cosmetic Dentistry', null, null, [
      ['teeth-whitening', 'بلیچینگ (سفید کردن دندان)', 'Teeth Whitening', 'بلیچینگ|سفید کردن دندان', 'teeth whitening|bleaching'],
      ['veneers', 'لمینت و ونیر', 'Veneers', 'لمینت|ونیر|کامپوزیت ونیر', 'veneers|laminate'],
    ]],
    ['pediatric-dentistry', 'دندان‌پزشکی کودکان', 'Pediatric Dentistry', null, null, [
      ['kids-dental-visit', 'معاینه دندان کودک', 'Kids Dental Visit', 'دندانپزشک اطفال|دندان بچه', 'pediatric dentist|kids dentist'],
    ]],
    ['periodontics', 'لثه', 'Periodontics', null, null, [
      ['gum-treatment', 'درمان لثه', 'Gum Treatment', 'جراحی لثه|لثه', 'gum treatment|periodontist'],
    ]],
  ]],
  ['wellness', 'آرامش و سلامت روان', 'Wellness & Mental Health', 'lotus', 0, [
    ['spa-massage', 'ماساژ و اسپا', 'Spa & Massage', 'spa', null, [
      ['relaxing-massage', 'ماساژ ریلکسی', 'Relaxing Massage', 'ماساژ|ماساژ آرامش بخش|ماساژ سوئدی', 'massage|swedish massage'],
      ['hot-stone-massage', 'ماساژ سنگ داغ', 'Hot Stone Massage', 'سنگ داغ', 'hot stone massage'],
    ]],
    ['psychology', 'مشاوره و روان‌شناسی', 'Psychology & Counseling', null, 1, [
      ['therapy-session', 'جلسه مشاوره روان‌شناسی', 'Therapy Session', 'روانشناس|مشاوره|روان درمانی', 'therapy|psychologist|counseling'],
    ]],
    ['family-counseling', 'مشاوره خانواده', 'Family Counseling', null, 1, [
      ['couples-counseling', 'مشاوره زوجین', 'Couples Counseling', 'مشاوره ازدواج|زوج درمانی|مشاوره خانواده', 'couples therapy|family counseling'],
    ]],
    ['meditation', 'مدیتیشن و تن‌آرامی', 'Meditation', null, null, [
      ['meditation-session', 'جلسه مدیتیشن', 'Meditation Session', 'مدیتیشن|تن آرامی|ذهن آگاهی', 'meditation|mindfulness'],
    ]],
  ]],
  ['rehab', 'توان‌بخشی و درمان', 'Rehabilitation & Therapy', 'physio', 1, [
    ['physiotherapy', 'فیزیوتراپی', 'Physiotherapy', null, null, [
      ['physio-session', 'جلسه فیزیوتراپی', 'Physiotherapy Session', 'فیزیوتراپ|فیزیوتراپی کمر|فیزیوتراپی زانو', 'physiotherapy|physical therapy|physio'],
    ]],
    ['occupational-therapy', 'کاردرمانی', 'Occupational Therapy', null, null, [
      ['ot-session', 'جلسه کاردرمانی', 'Occupational Therapy Session', 'کاردرمان', 'occupational therapy'],
    ]],
    ['speech-therapy', 'گفتاردرمانی', 'Speech Therapy', null, null, [
      ['speech-session', 'جلسه گفتاردرمانی', 'Speech Therapy Session', 'گفتار درمان|لکنت', 'speech therapy'],
    ]],
    ['therapeutic-massage', 'ماساژ درمانی', 'Therapeutic Massage', null, null, [
      ['therapeutic-massage-session', 'ماساژ درمانی', 'Therapeutic Massage', 'ماساژ طبی|ماساژ درمانی', 'therapeutic massage|medical massage'],
    ]],
  ]],
  ['fitness', 'ورزش و تناسب اندام', 'Fitness & Sports', 'dumbbell', 0, [
    ['personal-training', 'مربی شخصی', 'Personal Training', null, null, [
      ['pt-session', 'جلسه تمرین با مربی', 'Personal Training Session', 'مربی خصوصی|مربی بدنسازی', 'personal trainer|personal training'],
    ]],
    ['yoga-pilates', 'یوگا و پیلاتس', 'Yoga & Pilates', null, null, [
      ['yoga-class', 'کلاس یوگا', 'Yoga Class', 'یوگا', 'yoga'],
      ['pilates-class', 'کلاس پیلاتس', 'Pilates Class', 'پیلاتس', 'pilates'],
    ]],
    ['gym', 'باشگاه', 'Gym', null, null, [
      ['gym-session', 'جلسه باشگاه', 'Gym Session', 'بدنسازی|باشگاه', 'gym|workout'],
    ]],
    ['swimming', 'آموزش شنا', 'Swimming Lessons', null, null, [
      ['swim-lesson', 'جلسه آموزش شنا', 'Swimming Lesson', 'شنا|کلاس شنا', 'swimming lesson|swimming'],
    ]],
  ]],
  ['veterinary', 'دامپزشکی', 'Veterinary Services', 'paw', 1, [
    ['vet-clinic', 'کلینیک دامپزشکی', 'Vet Clinic', null, null, [
      ['vet-visit', 'ویزیت دامپزشک', 'Vet Visit', 'دامپزشک|دکتر حیوانات', 'vet|veterinarian'],
    ]],
    ['pet-vaccination', 'واکسیناسیون حیوانات', 'Pet Vaccination', null, null, [
      ['pet-vaccine', 'واکسن حیوان خانگی', 'Pet Vaccine', 'واکسن سگ|واکسن گربه|واکسن', 'pet vaccine|vaccination'],
    ]],
    ['pet-grooming', 'آرایش حیوانات', 'Pet Grooming', null, 0, [
      ['pet-grooming-session', 'آرایش و حمام حیوان', 'Pet Grooming', 'شستشوی سگ|آرایش سگ|آرایش گربه', 'pet grooming|dog grooming'],
    ]],
  ]],
  ['professional', 'خدمات شخصی و حرفه‌ای', 'Personal & Professional Services', 'briefcase', 0, [
    ['legal', 'مشاوره حقوقی', 'Legal Consulting', null, null, [
      ['legal-consult', 'جلسه مشاوره حقوقی', 'Legal Consultation', 'وکیل|مشاوره حقوقی', 'lawyer|legal advice'],
    ]],
    ['finance', 'مشاوره مالی و مالیاتی', 'Financial & Tax Consulting', null, null, [
      ['tax-consult', 'مشاوره مالیاتی', 'Tax Consultation', 'مالیات|حسابدار|اظهارنامه', 'tax|accountant'],
    ]],
    ['tutoring', 'آموزش خصوصی', 'Private Tutoring', null, null, [
      ['tutoring-session', 'کلاس خصوصی', 'Tutoring Session', 'معلم خصوصی|تدریس خصوصی', 'tutor|tutoring'],
    ]],
    ['photography', 'عکاسی', 'Photography', null, null, [
      ['photo-session', 'جلسه عکاسی', 'Photo Session', 'عکاس|آتلیه', 'photographer|photo shoot'],
    ]],
    ['tailoring', 'خیاطی', 'Tailoring', null, null, [
      ['tailoring-fitting', 'دوخت و اندازه‌گیری', 'Tailoring Fitting', 'خیاط|دوخت', 'tailor'],
    ]],
  ]],
  ['other', 'سایر خدمات', 'Other Services', 'dots', 0, [
    ['other-services', 'سایر', 'Other', null, null, []],
  ]],
];
