using System.Net;

namespace DmarcAnalyzer.Api.Application.Analytics;

/// <summary>Controls the worker pass that refreshes each domain's cached DMARC policy, and which resolver every lookup uses.</summary>
public sealed class DnsOptions
{
    /// <summary>The port a <see cref="Servers"/> entry gets when it names none.</summary>
    public const int DefaultPort = 53;

    /// <summary>Turns the refresh pass off entirely; page-view write-back still corrects what gets looked at.</summary>
    public bool Enabled { get; set; } = true;

    /// <summary>
    /// Floor freshness for every active domain. Detail-page views correct individual
    /// domains sooner, but this is what keeps domains nobody opens from going stale —
    /// which is exactly the case the cache exists to get right.
    /// </summary>
    public int RefreshIntervalHours { get; set; } = 6;

    /// <summary>
    /// Resolvers to query instead of the host's own, as IP addresses with an optional
    /// port (<c>1.1.1.1</c>, <c>10.0.0.53:5353</c>, <c>[2606:4700::1111]:53</c>). Empty —
    /// the default — uses whatever the host or container is configured with.
    /// <para>
    /// Exists for split-horizon DNS: a host whose resolver serves an internal copy of a
    /// zone answers authoritatively that the public DMARC and SPF records do not exist,
    /// and the console then reports them missing. Pointing lookups at a public resolver
    /// shows what the rest of the internet sees, which is what receivers act on.
    /// </para>
    /// </summary>
    public string[] Servers { get; set; } = [];

    /// <summary>
    /// <see cref="Servers"/> as endpoints, port 53 where none is given. Entries that are not
    /// an IP address come back in <paramref name="invalid"/> rather than being dropped:
    /// a resolver setting that silently falls back to the host's resolver would bring back
    /// exactly the problem it was set to fix, so the caller refuses to start instead.
    /// Hostnames are not accepted — resolving the resolver's own name would go through
    /// the host's DNS, the thing being replaced.
    /// </summary>
    public static IReadOnlyList<IPEndPoint> ParseServers(IEnumerable<string>? entries, out IReadOnlyList<string> invalid)
    {
        var endpoints = new List<IPEndPoint>();
        var rejected = new List<string>();

        foreach (var raw in entries ?? [])
        {
            var entry = raw?.Trim() ?? string.Empty;
            if (entry.Length == 0)
            {
                continue;
            }

            if (IPEndPoint.TryParse(entry, out var endpoint))
            {
                // IPEndPoint.TryParse yields port 0 when the entry names none.
                endpoints.Add(endpoint.Port == 0 ? new IPEndPoint(endpoint.Address, DefaultPort) : endpoint);
            }
            else
            {
                rejected.Add(entry);
            }
        }

        invalid = rejected;
        return endpoints;
    }
}
