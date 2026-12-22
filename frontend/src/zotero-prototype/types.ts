export interface PrototypeDocument {
  id: string;
  title: string;
  authors: string;
  year: string;
  type: string;
  language: string;
  publisher: string;
  abstract: string;
  tags: string[];
  collection: string;
  script?: 'mongolian' | 'arabic' | 'tibetan';
}
