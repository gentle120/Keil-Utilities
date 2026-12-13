export interface SourceOptionRow {
    label?: string;
    value: string;
    origin?: string;
    path?: boolean;
}

export interface SourceOptionPage {
    id: 'effective' | 'declarations' | 'editor';
    label: string;
    sections: { title: string; rows: SourceOptionRow[] }[];
    notes: string[];
}

export interface SourcePanelData {
    title: string;
    subtitle: string;
    toolchain: string;
    pages: SourceOptionPage[];
    copy: string;
    reveal: string;
    copied: string;
    failure: string;
    text: string;
    nav: string;
}
