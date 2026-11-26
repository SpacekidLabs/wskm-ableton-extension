# vendor/

The Ableton Extensions SDK is not on npm. Get it from the Ableton beta program:

1. Join the beta (https://www.ableton.com/beta/) and install a Live Suite beta ≥ 12.4.5.
2. Download *Extensions SDK and Documentation* from https://ableton.github.io/extensions-sdk/ (Centercode login).
3. Unzip it and copy the two tarballs here:

```
vendor/ableton-extensions-sdk-<version>.tgz
vendor/ableton-extensions-cli-<version>.tgz
```

4. Install them and switch type-checking to the official types:

```bash
npm install ./vendor/ableton-extensions-sdk-*.tgz
npm install -D ./vendor/ableton-extensions-cli-*.tgz
```

Then delete the `paths` entry for `@ableton-extensions/sdk` in `tsconfig.json`
so `tsc` uses the SDK's own `.d.ts` instead of `types/ableton-extensions-sdk.d.ts`.

The tarballs are git-ignored; don't commit them.
