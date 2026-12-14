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
    if (req.http.Authorization != "" || req.http.Cookie != "") {
        return (pass);
    }
}

sub vcl_backend_response {
    if (beresp.http.Set-Cookie != "") {
        set beresp.uncacheable = true;
        set beresp.ttl = 0s;
    }
}
