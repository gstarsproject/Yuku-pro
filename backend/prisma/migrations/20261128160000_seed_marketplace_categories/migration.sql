INSERT INTO "Category" ("id","name","slug","pillar","isActive")
VALUES
(gen_random_uuid(),'Wisata & Aktivitas','wisata-aktivitas','EXPERIENCE',TRUE),
(gen_random_uuid(),'Kelas & Workshop','kelas-workshop','EXPERIENCE',TRUE),
(gen_random_uuid(),'Event & Komunitas','event-komunitas','EXPERIENCE',TRUE),
(gen_random_uuid(),'Travel & Trip','travel-trip','EXPERIENCE',TRUE),
(gen_random_uuid(),'Olahraga & Outdoor','olahraga-outdoor','EXPERIENCE',TRUE),
(gen_random_uuid(),'Fotografi & Konten','fotografi-konten','EXPERIENCE',TRUE),
(gen_random_uuid(),'Desain & Kreatif','desain-kreatif','PRO',TRUE),
(gen_random_uuid(),'Teknologi & Digital','teknologi-digital','PRO',TRUE),
(gen_random_uuid(),'Bisnis & Konsultasi','bisnis-konsultasi','PRO',TRUE),
(gen_random_uuid(),'Pendidikan & Tutor','pendidikan-tutor','PRO',TRUE),
(gen_random_uuid(),'Kecantikan & Perawatan','kecantikan-perawatan','PRO',TRUE),
(gen_random_uuid(),'Rumah & Perbaikan','rumah-perbaikan','PRO',TRUE),
(gen_random_uuid(),'Jasa Profesional','jasa-profesional','PRO',TRUE)
ON CONFLICT ("slug") DO NOTHING;