using Microsoft.Extensions.Options;

namespace DmarcAnalyzer.Api.Application.Analytics;

/// <summary>DI registration for live DNS lookups and the cached DMARC policy.</summary>
public static class DnsServiceCollectionExtensions
{
    /// <summary>
    /// The DNS chain, registered in one place for the worker and API hosts — a
    /// <c>Dns__Servers</c> setting honoured by only one of them would leave the domain
    /// list and the detail page reading different resolvers.
    /// Requires AddMemoryCache, which both hosts provide.
    /// </summary>
    public static IServiceCollection AddDnsResolution(this IServiceCollection services, IConfiguration configuration)
    {
        services.AddOptions<DnsOptions>()
            .Bind(configuration.GetSection("Dns"))
            .ValidateOnStart();
        services.AddSingleton<IValidateOptions<DnsOptions>, DnsOptionsValidator>();

        services.AddSingleton<IDnsClientProvider, DnsClientProvider>();
        services.AddSingleton<IAuthoritativeDnsClientLocator, AuthoritativeDnsClientLocator>();
        services.AddSingleton<IDnsTxtResolver, DnsTxtResolver>();
        services.AddScoped<IDmarcPolicyResolver, DmarcPolicyResolver>();
        services.AddScoped<IDnsPolicyCache, DnsPolicyCache>();

        return services;
    }
}
