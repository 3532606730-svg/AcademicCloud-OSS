export type MofaCatalogue = { rows: { id: string; title: string; shelf: string; start: string; end: string; series: string }[]; datasets: { series: string; url: string; count: number }[] };
export type ExhibitCatalogue = { rows: { id: string; title: string; pages: { number: number; file: string }[] }[] };
export type NaojCatalogue = { rows: { id: string; title: string; kana: string; holder: string; digital: string }[] };
