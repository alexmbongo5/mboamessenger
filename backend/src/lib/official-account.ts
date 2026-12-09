const OFFICIAL_NAME = 'mboamessenger';
const CONFUSABLES: Record<string, string> = {
  а: 'a',
  е: 'e',
  о: 'o',
  ο: 'o',
  с: 'c',
  р: 'p',
  х: 'x',
  і: 'i',
  м: 'm',
  α: 'a',
  в: 'b',
  ѕ: 's',
  ſ: 's',
  β: 'b',
  0: 'o',
  1: 'i',
};

export function isReservedOfficialName(value: string): boolean {
  const folded = value
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[аесрхіом01οαвѕſβ]/g, (character) => CONFUSABLES[character] ?? character)
    .replace(/[^a-z0-9]/g, '');
  return folded === OFFICIAL_NAME;
}
