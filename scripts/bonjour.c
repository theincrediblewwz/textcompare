#include <arpa/inet.h>
#include <dns_sd.h>
#include <poll.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static const char type[] = "_tc-lumen-md._tcp";

static void DNSSD_API registered(DNSServiceRef ref, DNSServiceFlags flags, DNSServiceErrorType error,
                                 const char *name, const char *regtype, const char *domain, void *context) {
    *(DNSServiceErrorType *)context = error;
}

static void DNSSD_API resolved(DNSServiceRef ref, DNSServiceFlags flags, uint32_t index, DNSServiceErrorType error,
                               const char *name, const char *host, uint16_t port, uint16_t txt_len,
                               const unsigned char *txt, void *context) {
    if (!error && index == kDNSServiceInterfaceIndexLocalOnly) *(uint16_t *)context = ntohs(port);
}

static int publish(const char *name, uint16_t port) {
    DNSServiceRef service;
    DNSServiceErrorType callback_error = kDNSServiceErr_NoError;
    if (DNSServiceRegister(&service, kDNSServiceFlagsNoAutoRename, kDNSServiceInterfaceIndexLocalOnly,
                           name, type, "local.", NULL, htons(port), 0, NULL, registered, &callback_error)) return 1;
    struct pollfd fds[] = {{DNSServiceRefSockFD(service), POLLIN, 0}, {STDIN_FILENO, POLLIN, 0}};
    // The parent keeps stdin open for the lifetime of its HTTP listener.
    while (poll(fds, 2, -1) > 0 && !fds[1].revents) {
        if (!(fds[0].revents & POLLIN) || DNSServiceProcessResult(service) || callback_error) break;
    }
    DNSServiceRefDeallocate(service);
    return callback_error == kDNSServiceErr_NoError ? 0 : 1;
}

static int resolve_port(const char *name) {
    DNSServiceRef service;
    uint16_t port = 0;
    if (DNSServiceResolve(&service, 0, kDNSServiceInterfaceIndexLocalOnly, name,
                          type, "local.", resolved, &port)) return 1;
    struct pollfd fd = {DNSServiceRefSockFD(service), POLLIN, 0};
    if (poll(&fd, 1, 600) > 0 && (fd.revents & POLLIN)) DNSServiceProcessResult(service);
    DNSServiceRefDeallocate(service);
    if (!port) return 1;
    printf("%u\n", (unsigned)port);
    return 0;
}

int main(int argc, char **argv) {
    if (argc == 3 && strcmp(argv[1], "resolve") == 0) return resolve_port(argv[2]);
    if (argc != 4 || strcmp(argv[1], "publish") != 0) return 2;
    char *end;
    long port = strtol(argv[3], &end, 10);
    if (*end || port < 1 || port > UINT16_MAX) return 2;
    return publish(argv[2], (uint16_t)port);
}
