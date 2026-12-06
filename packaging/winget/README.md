# WinGet manifest template

Save the following as `huangpufan.Jotmori.yaml` to validate a local manifest for the tagged Windows x64 release. The identifier is proposed for packaging. Catalog publication is a separate step.

```yaml
PackageIdentifier: huangpufan.Jotmori
PackageVersion: 0.2.0
PackageLocale: en-US
Publisher: huangpufan
PackageName: Jotmori
License: MIT
ShortDescription: Offline Markdown sticky notes for Windows 11.
Installers:
  - Architecture: x64
    InstallerType: nullsoft
    Scope: user
    InstallerUrl: https://github.com/huangpufan/jotmori/releases/download/v0.2.0/jotmori_0.2.0_x64-setup.exe
    InstallerSha256: 87372402c8394eb7b0d0d9b2456ebd5b3d873b5c4a9ec501911413da7c5d1029
ManifestType: singleton
ManifestVersion: 1.12.0
```

For the next release, download the exact asset from its published tag. Compare its length and `Get-FileHash -Algorithm SHA256` output with that release's checksum. Update the version, URL and digest together. Run `winget validate --manifest .\huangpufan.Jotmori.yaml` and test installation and removal under a disposable Windows user before submitting to a catalog. Apply the same verified release identity to the Scoop manifest. [WinGet manifest guide](https://learn.microsoft.com/en-us/windows/package-manager/package/manifest) · [Scoop manifest](../scoop/jotmori.json)
