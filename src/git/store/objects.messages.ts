import { catalog } from '../../i18n/catalog.ts';

export const m = catalog({
  en: {
    badOid: (oid: string) => `»${oid}« is not an object id of this backlog repo`,
    corruptObject: (oid: string) => `Object »${oid}« is corrupt`,
    corruptPack: (file: string) => `Pack »${file}« is corrupt or unreadable`,
    badAlternates: (file: string) => `Alternates in »${file}« are not supported`,
    malformed: (kind: string) => `Malformed »${kind}« object`,
  },
  de: {
    badOid: (oid: string) => `»${oid}« ist keine Objekt-ID dieses Backlog-Repos`,
    corruptObject: (oid: string) => `Objekt »${oid}« ist beschädigt`,
    corruptPack: (file: string) => `Pack »${file}« ist beschädigt oder nicht lesbar`,
    badAlternates: (file: string) => `Alternates in »${file}« werden nicht unterstützt`,
    malformed: (kind: string) => `»${kind}«-Objekt ist fehlerhaft`,
  },
});
