export const money = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' });
export const paise = price => Math.round(Number(price) * 100);
