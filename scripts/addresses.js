import { digest } from './shared.js';

const types = {
  вул: 'вул', вулиця: 'вул', ул: 'вул', улица: 'вул', пров: 'пров', провулок: 'пров', пер: 'пров',
  пр: 'просп', просп: 'просп', проспект: 'просп', бул: 'бул', бульвар: 'бул', жм: 'жм',
  пл: 'пл', площа: 'пл', наб: 'наб', набережна: 'наб', алея: 'алея', проїзд: 'проїзд',
  узвіз: 'узвіз', шосе: 'шосе', тупик: 'тупик', майдан: 'майдан',
};

export const normalize = value => String(value ?? '').normalize('NFKC').trim().toLowerCase();

export function streetName(value) {
  const words = normalize(value).replace(/(^|\s)б-р(?=[\s.]|$)/gu, '$1бул')
    .replace(/(^|\s)(?:ж\s*\/\s*м|житловий масив)(?=[\s.]|$)/gu, '$1жм')
    .replace(/[.,–—-]/g, ' ').trim().split(/\s+/);
  if (!words[0] || words.some(word => /[/();]/u.test(word))) return null;
  const type = Object.hasOwn(types, words[0]) ? types[words.shift()]
    : Object.hasOwn(types, words.at(-1)) ? types[words.pop()] : '';
  const name = words.filter(word => word !== 'ім' && word !== 'імені');
  const token = name.map(word => word.replace(/[’'ʼ`]/g, '')).sort().join(' ');
  return token ? { type, token, words: name } : null;
}

export function streetAliases(value) {
  const text = String(value ?? '');
  const former = text.match(/\((?:колишня\s+|стара\s+)?((?:вул\.|вулиця|пров\.|провулок|просп\.|проспект|наб\.|набережна|площа)\s+[^)]+)\)\s*$/iu);
  const base = former ? text.slice(0, former.index) : text;
  return [streetName(base), former ? streetName(former[1]) : null].filter(Boolean);
}

export function houseNumber(value) {
  const number = normalize(String(value ?? '').replace(/№/gu, ' ')).replace(/^(?:(?:будинок|буд\.?)\s*)+/u, '')
    .replace(/\s*(?:корпус|корп\.?|к\.)\s*(?=\d|[а-яіїєґ]\s*$)/gu, 'к')
    .replace(/\s*\/?\s*(?:секція|секц\.?)\s*(?=\d)/gu, '/секц')
    .replace(/[\s.]+/g, '').replace(/^(\d+)[-–—](?=[а-яіїєґa-z]$)/u, '$1')
    .replace(/(\d)k(?=\d)/g, '$1к')
    .replace(/(\d)([abcehikmoptxy])(?=$|[/-])/g, (_, digit, letter) => digit + 'авсенікмортху'['abcehikmoptxy'.indexOf(letter)]);
  return /^\d[\dа-яіїєґa-z/]*$/u.test(number) && !number.includes('//') && number.length <= 24 ? number : '';
}

export const sameStreet = (a, b) => a.token === b.token && (!a.type || !b.type || a.type === b.type);

export function address(street, number) {
  const name = streetName(street), home = houseNumber(number);
  if (!name || !home || street.length > 160) return null;
  return { name, home, key: digest([name.type, name.token, home]) };
}

export const queueKey = value => /^\d{1,3}\.\d{1,2}$/.test(value) ? value.replace('.', '_') : '';
