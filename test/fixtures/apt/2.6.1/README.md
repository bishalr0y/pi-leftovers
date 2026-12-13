# dpkg-query 1.22 format fixture

Sanitized local package-database output in the fixed format used by the APT
adapter:

```sh
dpkg-query -W '-f=${binary:Package}\t${db:Status-Abbrev}\t${Version}\t${Architecture}\n'
```

Package names and versions are synthetic. `fx-a` is installed, `fx-old` has
only residual configuration (`rc`), and `fx-multi` is installed for two
architectures. No network or package mutation was performed. On Debian 12 the
same fields are emitted by dpkg-query 1.21/1.22; the parser relies on the dpkg
field contract rather than a particular patch release.
