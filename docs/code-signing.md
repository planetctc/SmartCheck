# Code signing and changing the certificate

smartCheck builds are signed with PLANET's own certificate (repository secrets `CODESIGN_PFX` and
`CODESIGN_PASSWORD`). From 0.19.9 an installed smartCheck only installs an update signed with a certificate
it knows: the build writes the accepted certificate thumbprints into `app/signer.json`.

If the certificate changes (the .pfx is lost, it expires and is made again, or the shop buys a commercial OV
certificate), the thumbprint changes. Copies that do not know the new thumbprint refuse every update; from
0.19.12 they say so ("更新文件的签名不对") and write the reason to `%ProgramData%\smartDisk\update.log`,
but they still have to be reinstalled by hand.

## Keep a backup

- Keep the .pfx file and its password somewhere safe besides GitHub (GitHub secrets cannot be read back).
- Note the certificate's expiry date. A self-signed certificate made with `New-SelfSignedCertificate` lasts
  1 year by default unless `-NotAfter` was given.

## Changing to a new certificate (two releases)

1. Make (or buy) the new certificate and read its thumbprint (40 hex characters), for example
   `(Get-PfxCertificate .\new.pfx).Thumbprint`.
2. Add a repository secret `CODESIGN_NEXT_THUMBPRINTS` with that thumbprint (several can be separated by commas).
   Do not change `CODESIGN_PFX` yet.
3. Build and publish a release as usual. It is still signed with the old certificate, so every installed copy
   accepts it, and it now also knows the new thumbprint.
4. Wait until the customer PCs have updated to that release (the back-office page shows each PC's version).
5. Replace `CODESIGN_PFX` / `CODESIGN_PASSWORD` with the new certificate, and set `CODESIGN_NEXT_THUMBPRINTS` to
   the old thumbprint (or remove it). Publish the next release, signed with the new certificate.

A PC that skipped step 3 refuses the release from step 5 and needs the new installer run by hand once.
