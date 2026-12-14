vcl 4.1;

# Generic demonstration origin only. Replace this VCL for each deployment;
# Sonyl does not assume that Hapro, Luna, or any other gateway is installed.
backend default {
    .host = "127.0.0.1";
    .port = "18081";
}

sub vcl_recv {
    if (req.method != "GET" && req.method != "HEAD") {
        return (pass);
    }
    # VCL header values are truthy when set and false when unset. Do not
    # compare a possibly absent header to an empty string.
    if (req.http.Authorization || req.http.Cookie) {
        return (pass);
    }
}

sub vcl_backend_response {
    # Never cache a response that sets a cookie. The built-in VCL applies
    # its normal Cache-Control / TTL rules after this policy check.
    if (beresp.http.Set-Cookie) {
        set beresp.uncacheable = true;
        set beresp.ttl = 0s;
    }
}
