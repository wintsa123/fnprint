FROM node:22-bookworm-slim

LABEL org.opencontainers.image.source="https://github.com/wintsa123/fnprint"

ARG DEBIAN_MIRROR=http://deb.debian.org
RUN --mount=type=secret,id=apt_ca,mode=0444 \
    if [ -f /run/secrets/apt_ca ]; then export SSL_CERT_FILE=/run/secrets/apt_ca; fi; \
    sed -i "s|http://deb.debian.org|$DEBIAN_MIRROR|g" /etc/apt/sources.list.d/debian.sources \
    && apt-get -o Acquire::https::CaInfo="${SSL_CERT_FILE:-/etc/ssl/certs/ca-certificates.crt}" update -o APT::Update::Error-Mode=any \
    && apt-get -o Acquire::https::CaInfo="${SSL_CERT_FILE:-/etc/ssl/certs/ca-certificates.crt}" install -y --no-install-recommends ca-certificates cups \
       ghostscript poppler-utils imagemagick python3-pil libreoffice-writer libreoffice-calc \
       libreoffice-impress fonts-noto-cjk avahi-utils avahi-daemon dbus libnss-wrapper \
       printer-driver-brlaser printer-driver-cjet printer-driver-escpr printer-driver-foo2zjs \
       printer-driver-gutenprint printer-driver-hpcups printer-driver-oki printer-driver-splix \
    && chmod 0755 /usr/lib/cups/backend/dnssd /usr/lib/cups/backend/lpd /usr/lib/cups/backend/mdns /usr/lib/cups/backend/usb \
    && dbus-uuidgen --ensure=/etc/machine-id \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /opt/fnprint
COPY server ./server
COPY docker/entrypoint.sh ./entrypoint.sh
USER 1000:1000
ENTRYPOINT ["/bin/bash", "/opt/fnprint/entrypoint.sh"]
