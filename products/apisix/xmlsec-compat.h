#ifndef FORGE_XMLSEC_COMPAT_H
#define FORGE_XMLSEC_COMPAT_H

/*
 * API7's pinned XMLSec fork exposes the explicit-type KeyLoadEx API.
 * lua-resty-saml 0.2.7 still calls the legacy private-key loader.
 * Preserve its intended private-key semantics at compile time.
 */
#define xmlSecCryptoAppKeyLoad(filename, format, password, password_callback, password_callback_context) \
    xmlSecCryptoAppKeyLoadEx((filename), xmlSecKeyDataTypePrivate, (format), \
                             (password), (password_callback), (password_callback_context))

#endif
