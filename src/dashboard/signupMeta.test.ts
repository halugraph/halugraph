import { signupMeta } from '../cloud/gateway/site';
import { readSignupInfo } from './signupMeta';

const page = (html: string) => new DOMParser().parseFromString(`<html><head>${html}</head></html>`, 'text/html');

describe('readSignupInfo', () => {
  it("reads the gateway's tag", () => {
    expect(readSignupInfo(page(signupMeta({ open: true, quotaGb: 5 })))).toEqual({ open: true, storageGb: 5 });
    expect(readSignupInfo(page(signupMeta({ open: false, quotaGb: 20 })))).toEqual({ open: false, storageGb: 20 });
  });

  it('no tag, or one that says something else: no sign-up; an odd size is left out', () => {
    expect(readSignupInfo(page(''))).toBeNull();
    expect(readSignupInfo(page('<meta name="halugraph-signup" content="maybe" data-storage-gb="5">'))).toBeNull();
    for (const gb of ['', '0', '-1', '1.5', 'x']) expect(readSignupInfo(page(`<meta name="halugraph-signup" content="open" data-storage-gb="${gb}">`))).toEqual({ open: true, storageGb: null });
    expect(readSignupInfo(page('<meta name="halugraph-signup" content="open">'))).toEqual({ open: true, storageGb: null });
  });
});
