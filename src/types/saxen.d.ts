declare module 'saxen' {
  export function decode(s: string): string;
  export class Parser {
    constructor(options?: { proxy?: boolean });
    on(event: 'openTag', cb: (elementName: string, attrs: () => Record<string, string>, decodeEntities: (s: string) => string, selfClosing: boolean) => void): this;
    on(event: 'closeTag', cb: (elementName: string, decodeEntities: (s: string) => string, selfClosing: boolean) => void): this;
    on(event: 'text' | 'cdata', cb: (value: string, decodeEntities: (s: string) => string) => void): this;
    on(event: 'error' | 'warn', cb: (err: Error) => void): this;
    parse(xml: string): Error | null;
    stop(): void;
  }
}
