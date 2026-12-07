-- listings: the two properties that were hard-coded in the old index.html
INSERT OR IGNORE INTO listings (
  id, ref, slug, status, type, title, locality, area_slug, landmarks, size_sqft, dimensions,
  price_inr, price_unit, price_note, negotiable, rental_income_inr, floors, highlights,
  description, badge, source, created_at, updated_at, published_at
) VALUES (
  'lst_seed_medical_line', 'BP-001', 'medical-line-plots-banda-bp-001', 'live', 'plot',
  'Medical Line Plots', 'Medical Line, Banda', 'banda',
  '["Sangeeta Hospital ke peeche","Banda Nursery saamne","Nawab Tank walkway paas"]',
  NULL, NULL, 2000, 'per_sqft', 'onwards', 0, NULL, NULL,
  '["Sirf 8–10 plots bache"]',
  'Prime location — medical hospital road par. Sizes alag-alag available hain. Limited plots baaki hain.',
  'Premium Plotting', 'seed', '2026-04-05T00:00:00.000Z', '2026-04-05T00:00:00.000Z', '2026-04-05T00:00:00.000Z'
), (
  'lst_seed_indira_nagar', 'BP-002', 'indira-nagar-house-banda-bp-002', 'live', 'house',
  'Indira Nagar House', 'Indira Nagar, Banda', 'banda',
  '[]', 3200, '40×80 ft', 15000000, 'total', NULL, 1, 30000, 'Ground + 1st Floor',
  '["Good Colony"]',
  'Ground floor owner ke liye, pehli manzil mein 8–10 rooms already rented. Achhi rental income wali property.',
  'For Sale', 'seed', '2026-04-05T00:00:00.000Z', '2026-04-05T00:00:00.000Z', '2026-04-05T00:00:00.000Z'
);

INSERT OR IGNORE INTO listing_media (id, listing_id, url, kind, sort, created_at) VALUES
  ('med_seed_ml_4', 'lst_seed_medical_line', '/images/plot-medical-4.jpeg', 'image', 0, '2026-04-05T00:00:00.000Z'),
  ('med_seed_ml_1', 'lst_seed_medical_line', '/images/plot-medical-1.jpeg', 'image', 1, '2026-04-05T00:00:00.000Z'),
  ('med_seed_ml_2', 'lst_seed_medical_line', '/images/plot-medical-2.jpeg', 'image', 2, '2026-04-05T00:00:00.000Z'),
  ('med_seed_ml_3', 'lst_seed_medical_line', '/images/plot-medical-3.jpeg', 'image', 3, '2026-04-05T00:00:00.000Z'),
  ('med_seed_in_1', 'lst_seed_indira_nagar', '/images/house-indira-1.jpeg', 'image', 0, '2026-04-05T00:00:00.000Z'),
  ('med_seed_in_v', 'lst_seed_indira_nagar', '/videos/house-indira-walkthrough.mp4', 'video', 1, '2026-04-05T00:00:00.000Z');
