import { connectDatabase } from '../backend/database.js';

const url = new URL(process.env.PRODUCT_DATABASE_URL);
if (url.hostname !== '127.0.0.1' || url.port !== '55432' || url.pathname !== '/flash_product') {
  throw new Error('Sample products require the local store.');
}

const origin = process.env.APP_ORIGIN || 'http://127.0.0.1:5173';
const categories = [
  { name: 'Home decor', slug: 'home-decor', products: [
    { title: 'Olive table lamp', price: '1899.00', imageUrl: origin + '/catalogue/lamp.jpg',
      description: 'A low dome shade in brushed olive green casts a warm pool of light on a desk or bedside table.' },
    { title: 'Terracotta bud vase', price: '549.00', imageUrl: origin + '/catalogue/vase.jpg',
      description: 'A small speckled clay vase with a narrow opening for a single stem.' }
  ] },
  { name: 'Tableware', slug: 'tableware', products: [
    { title: 'Scalloped mug', price: '349.50', imageUrl: origin + '/catalogue/mug.jpg',
      description: 'An ivory stoneware mug with gently fluted sides and a generous round handle.' }
  ] },
  { name: 'Textiles', slug: 'textiles', products: [
    { title: 'Cotton throw', price: '1299.00', imageUrl: origin + '/catalogue/throw.jpg',
      description: 'A soft oatmeal cotton throw with a textured weave and a fringed edge.' }
  ] }
];

const db = connectDatabase(url.href);
try {
  await db.$transaction(categories.map(({ name, slug, products }) => db.category.upsert({
    where: { slug }, update: {}, create: { name, slug, products: { create: products } }
  })));
} finally {
  await db.$disconnect();
}
