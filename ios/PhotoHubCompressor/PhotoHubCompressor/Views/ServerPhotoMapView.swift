import MapKit
import SwiftUI
import UIKit

/// Visual cluster bucket rendered on the iOS Cloud Gallery Map.
struct MapVisualCluster: Identifiable, Equatable {
    let id: String
    let label: String
    let lat: Double
    let lng: Double
    let minLat: Double
    let maxLat: Double
    let minLng: Double
    let maxLng: Double
    let coverHash: String
    let photos: [ServerPhoto]

    var count: Int { photos.count }
    var spread: Double { max(abs(maxLat - minLat), abs(maxLng - minLng)) }
    var coordinate: CLLocationCoordinate2D { CLLocationCoordinate2D(latitude: lat, longitude: lng) }

    static func build(from photos: [ServerPhoto], latitudeDelta: Double) -> [MapVisualCluster] {
        guard !photos.isEmpty else { return [] }
        // Approximate zoom level from latitudeDelta for smooth screen-grid clustering
        let clampedDelta = max(0.0005, min(180.0, latitudeDelta))
        let zoom = max(1, min(19, Int(round(log2(360.0 / clampedDelta)))))
        let worldSize = 256.0 * pow(2.0, Double(zoom))
        let cellPx: Double = zoom >= 16 ? 44 : (zoom >= 12 ? 56 : 64)

        struct Bucket {
            let id: String
            var latSum: Double = 0
            var lngSum: Double = 0
            var minLat: Double
            var maxLat: Double
            var minLng: Double
            var maxLng: Double
            let coverHash: String
            let label: String
            var photos: [ServerPhoto] = []
        }

        var buckets: [String: Bucket] = [:]
        var order: [String] = []

        for p in photos {
            guard let lat = p.gpsLat, let lng = p.gpsLng, lat.isFinite, lng.isFinite else { continue }
            let cLat = max(-85.0511, min(85.0511, lat))
            let latRad = cLat * .pi / 180.0
            let x = ((lng + 180.0) / 360.0) * worldSize
            let y = ((1.0 - log(tan(latRad) + 1.0 / cos(latRad)) / .pi) / 2.0) * worldSize
            let key = "\(zoom):\(Int(floor(x / cellPx))):\(Int(floor(y / cellPx)))"
            var bucket: Bucket
            if let existing = buckets[key] {
                bucket = existing
            } else {
                order.append(key)
                let fallbackLabel = String(format: "%.3f, %.3f", lat, lng)
                bucket = Bucket(
                    id: key,
                    minLat: lat,
                    maxLat: lat,
                    minLng: lng,
                    maxLng: lng,
                    coverHash: p.hash,
                    label: (p.locationLabel?.isEmpty == false ? p.locationLabel! : fallbackLabel)
                )
            }
            bucket.latSum += lat
            bucket.lngSum += lng
            bucket.minLat = min(bucket.minLat, lat)
            bucket.maxLat = max(bucket.maxLat, lat)
            bucket.minLng = min(bucket.minLng, lng)
            bucket.maxLng = max(bucket.maxLng, lng)
            bucket.photos.append(p)
            buckets[key] = bucket
        }

        return order.compactMap { key in
            guard let b = buckets[key], !b.photos.isEmpty else { return nil }
            let n = Double(b.photos.count)
            return MapVisualCluster(
                id: b.id,
                label: b.label,
                lat: b.latSum / n,
                lng: b.lngSum / n,
                minLat: b.minLat,
                maxLat: b.maxLat,
                minLng: b.minLng,
                maxLng: b.maxLng,
                coverHash: b.coverHash,
                photos: b.photos
            )
        }
    }
}

struct ServerPhotoMapView: View {
    @ObservedObject var settings: AppSettings
    let focusPhoto: ServerPhoto?
    let onOpenPhoto: (ServerPhoto, [ServerPhoto]) -> Void
    let onClearFocus: () -> Void

    @State private var mapPhotos: [ServerPhoto] = []
    @State private var placeClusters: [PhotoMapCluster] = []
    @State private var geoTaggedCount: Int = 0
    @State private var remainingToScan: Int = 0
    @State private var isLoading: Bool = false
    @State private var isRescanning: Bool = false
    @State private var errorMessage: String?
    @State private var selectedClusterSheet: MapVisualCluster?
    @State private var region = MKCoordinateRegion(
        center: CLLocationCoordinate2D(latitude: 20, longitude: 0),
        span: MKCoordinateSpan(latitudeDelta: 80, longitudeDelta: 80)
    )
    @State private var regionRevision: Int = 0

    private var visualClusters: [MapVisualCluster] {
        MapVisualCluster.build(from: mapPhotos, latitudeDelta: region.span.latitudeDelta)
    }

    var body: some View {
        ZStack(alignment: .bottom) {
            mapContent
                .ignoresSafeArea(edges: .bottom)

            // Top floating status & action buttons
            VStack(spacing: 8) {
                HStack(spacing: 8) {
                    HStack(spacing: 6) {
                        Image(systemName: "map.fill")
                            .font(.caption.weight(.bold))
                            .foregroundColor(PhotoHubPalette.orange)
                        Text(
                            isLoading
                                ? "Loading places…"
                                : "\(geoTaggedCount) geo-tagged"
                        )
                        .font(.caption.weight(.bold))
                        .foregroundColor(PhotoHubPalette.ink)
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .background(.ultraThinMaterial, in: Capsule())

                    Spacer()

                    Button {
                        fitAllPins()
                    } label: {
                        Image(systemName: "scope")
                            .font(.subheadline.weight(.bold))
                            .foregroundColor(PhotoHubPalette.ink)
                            .frame(width: 36, height: 36)
                            .background(.ultraThinMaterial, in: Circle())
                    }
                    .accessibilityLabel("Fit All Pins")

                    Button {
                        Task { await loadMap(rescan: true) }
                    } label: {
                        HStack(spacing: 5) {
                            if isRescanning {
                                ProgressView()
                                    .controlSize(.mini)
                                    .tint(PhotoHubPalette.orange)
                            } else {
                                Image(systemName: "arrow.clockwise")
                                    .font(.caption.weight(.bold))
                            }
                            Text(isRescanning ? "Scanning…" : "Scan GPS")
                                .font(.caption.weight(.bold))
                        }
                        .foregroundColor(PhotoHubPalette.orange)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 8)
                        .background(.ultraThinMaterial, in: Capsule())
                    }
                    .disabled(isRescanning || isLoading)
                }
                .padding(.horizontal, 12)
                .padding(.top, 10)

                if let err = errorMessage {
                    Text(err)
                        .font(.caption.weight(.semibold))
                        .foregroundColor(.white)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 6)
                        .background(PhotoHubPalette.rose.opacity(0.9), in: Capsule())
                }

                Spacer()
            }

            // Bottom horizontal Place Pills
            if !placeClusters.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(placeClusters) { place in
                            Button {
                                flyTo(lat: place.lat, lng: place.lng, delta: 0.08)
                            } label: {
                                HStack(spacing: 5) {
                                    Image(systemName: "mappin.circle.fill")
                                        .font(.caption)
                                        .foregroundColor(PhotoHubPalette.orange)
                                    Text("\(place.label) (\(place.count))")
                                        .font(.caption.weight(.bold))
                                        .foregroundColor(PhotoHubPalette.ink)
                                        .lineLimit(1)
                                }
                                .padding(.horizontal, 12)
                                .padding(.vertical, 8)
                                .background(.ultraThinMaterial, in: Capsule())
                                .overlay(
                                    Capsule().stroke(PhotoHubPalette.cardBorder, lineWidth: 1)
                                )
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.horizontal, 12)
                    .padding(.bottom, 14)
                }
            }
        }
        .task {
            await loadMap(rescan: false)
        }
        .onChange(of: focusPhoto?.hash) { _ in
            applyFocusIfNeeded()
        }
        .sheet(item: $selectedClusterSheet) { cluster in
            MapClusterPhotosSheet(
                cluster: cluster,
                settings: settings,
                onSelectPhoto: { photo in
                    selectedClusterSheet = nil
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) {
                        onOpenPhoto(photo, cluster.photos)
                    }
                }
            )
            .applyMapSheetDetents()
        }
    }

    @ViewBuilder
    private var mapContent: some View {
        if #available(iOS 17.0, *) {
            ModernMapKitPhotoView(
                clusters: visualClusters,
                region: $region,
                regionRevision: regionRevision,
                settings: settings,
                onPinTap: handlePinTap
            )
        } else {
            LegacyMKMapPhotoView(
                clusters: visualClusters,
                region: $region,
                regionRevision: regionRevision,
                onPinTap: handlePinTap
            )
        }
    }

    private func handlePinTap(_ cluster: MapVisualCluster) {
        if cluster.count == 1, let only = cluster.photos.first {
            onOpenPhoto(only, mapPhotos.isEmpty ? [only] : mapPhotos)
            return
        }
        if region.span.latitudeDelta > 0.04 && cluster.spread > 0.002 {
            let latSpan = max(0.01, cluster.spread * 1.55)
            flyTo(lat: cluster.lat, lng: cluster.lng, delta: latSpan)
        } else {
            selectedClusterSheet = cluster
        }
    }

    private func flyTo(lat: Double, lng: Double, delta: Double) {
        region = MKCoordinateRegion(
            center: CLLocationCoordinate2D(latitude: lat, longitude: lng),
            span: MKCoordinateSpan(latitudeDelta: delta, longitudeDelta: delta)
        )
        regionRevision += 1
    }

    private func fitAllPins() {
        let valid = mapPhotos.compactMap { p -> CLLocationCoordinate2D? in
            guard let lat = p.gpsLat, let lng = p.gpsLng else { return nil }
            return CLLocationCoordinate2D(latitude: lat, longitude: lng)
        }
        guard !valid.isEmpty else { return }
        if valid.count == 1, let first = valid.first {
            flyTo(lat: first.latitude, lng: first.longitude, delta: 0.08)
            return
        }
        var minLat = valid[0].latitude
        var maxLat = valid[0].latitude
        var minLng = valid[0].longitude
        var maxLng = valid[0].longitude
        for c in valid {
            minLat = min(minLat, c.latitude)
            maxLat = max(maxLat, c.latitude)
            minLng = min(minLng, c.longitude)
            maxLng = max(maxLng, c.longitude)
        }
        let center = CLLocationCoordinate2D(
            latitude: (minLat + maxLat) / 2.0,
            longitude: (minLng + maxLng) / 2.0
        )
        let latDiff = maxLat - minLat
        let lngDiff = maxLng - minLng
        if latDiff < 0.01 && lngDiff < 0.01 {
            flyTo(lat: center.latitude, lng: center.longitude, delta: 0.08)
            return
        }
        let span = MKCoordinateSpan(
            latitudeDelta: max(0.06, latDiff * 1.45),
            longitudeDelta: max(0.06, lngDiff * 1.45)
        )
        region = MKCoordinateRegion(center: center, span: span)
        regionRevision += 1
    }

    private func applyFocusIfNeeded() {
        if let p = focusPhoto, let lat = p.gpsLat, let lng = p.gpsLng {
            flyTo(lat: lat, lng: lng, delta: 0.015)
            onClearFocus()
        }
    }

    @MainActor
    private func loadMap(rescan: Bool) async {
        if rescan {
            isRescanning = true
        } else {
            isLoading = true
        }
        errorMessage = nil
        defer {
            isLoading = false
            isRescanning = false
        }
        do {
            let resp = try await PhotoHubAPIClient(settings: settings).fetchPhotoMap(rescan: rescan)
            mapPhotos = resp.photos
            placeClusters = resp.clusters
            geoTaggedCount = resp.geoTaggedCount
            remainingToScan = resp.remainingToScan ?? 0
            if focusPhoto?.gpsLat != nil && focusPhoto?.gpsLng != nil {
                applyFocusIfNeeded()
            } else if !rescan {
                fitAllPins()
            }
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}

@available(iOS 17.0, *)
private struct ModernMapKitPhotoView: View {
    let clusters: [MapVisualCluster]
    @Binding var region: MKCoordinateRegion
    let regionRevision: Int
    @ObservedObject var settings: AppSettings
    let onPinTap: (MapVisualCluster) -> Void

    @State private var cameraPosition: MapCameraPosition = .automatic

    var body: some View {
        Map(position: $cameraPosition) {
            ForEach(clusters) { cluster in
                Annotation("", coordinate: cluster.coordinate, anchor: .bottom) {
                    Button {
                        onPinTap(cluster)
                    } label: {
                        MapPhotoPinBadge(cluster: cluster, settings: settings)
                    }
                    .buttonStyle(.plain)
                }
            }
        }
        .mapStyle(.standard(elevation: .realistic))
        .onMapCameraChange(frequency: .onEnd) { context in
            region = context.region
        }
        .onChange(of: regionRevision) { _, _ in
            withAnimation(.easeInOut(duration: 0.35)) {
                cameraPosition = .region(region)
            }
        }
    }
}

private struct LegacyMKMapPhotoView: UIViewRepresentable {
    let clusters: [MapVisualCluster]
    @Binding var region: MKCoordinateRegion
    let regionRevision: Int
    let onPinTap: (MapVisualCluster) -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(parent: self)
    }

    func makeUIView(context: Context) -> MKMapView {
        let mapView = MKMapView()
        mapView.delegate = context.coordinator
        mapView.setRegion(region, animated: false)
        return mapView
    }

    func updateUIView(_ uiView: MKMapView, context: Context) {
        context.coordinator.parent = self
        if context.coordinator.lastRevision != regionRevision {
            context.coordinator.lastRevision = regionRevision
            uiView.setRegion(region, animated: true)
        }
        uiView.removeAnnotations(uiView.annotations)
        for c in clusters {
            let ann = ClusterAnnotation(cluster: c)
            uiView.addAnnotation(ann)
        }
    }

    final class ClusterAnnotation: NSObject, MKAnnotation {
        let cluster: MapVisualCluster
        var coordinate: CLLocationCoordinate2D { cluster.coordinate }
        var title: String? { "\(cluster.label) (\(cluster.count))" }
        init(cluster: MapVisualCluster) { self.cluster = cluster }
    }

    final class Coordinator: NSObject, MKMapViewDelegate {
        var parent: LegacyMKMapPhotoView
        var lastRevision: Int = -1
        init(parent: LegacyMKMapPhotoView) { self.parent = parent }

        func mapView(_ mapView: MKMapView, regionDidChangeAnimated animated: Bool) {
            DispatchQueue.main.async {
                self.parent.region = mapView.region
            }
        }

        func mapView(_ mapView: MKMapView, viewFor annotation: MKAnnotation) -> MKAnnotationView? {
            guard let ann = annotation as? ClusterAnnotation else { return nil }
            let id = "PhotoMapPin"
            let view = (mapView.dequeueReusableAnnotationView(withIdentifier: id) as? MKMarkerAnnotationView)
                ?? MKMarkerAnnotationView(annotation: ann, reuseIdentifier: id)
            view.annotation = ann
            view.markerTintColor = UIColor(PhotoHubPalette.orange)
            view.glyphText = ann.cluster.count > 1 ? "\(ann.cluster.count)" : "📷"
            return view
        }

        func mapView(_ mapView: MKMapView, didSelect view: MKAnnotationView) {
            guard let ann = view.annotation as? ClusterAnnotation else { return }
            mapView.deselectAnnotation(ann, animated: false)
            parent.onPinTap(ann.cluster)
        }
    }
}

private struct MapPhotoPinBadge: View {
    let cluster: MapVisualCluster
    @ObservedObject var settings: AppSettings
    @State private var thumb: UIImage?

    var body: some View {
        ZStack(alignment: .topTrailing) {
            Group {
                if let thumb {
                    Image(uiImage: thumb)
                        .resizable()
                        .scaledToFill()
                } else {
                    PhotoHubPalette.softPeach
                        .overlay(
                            Image(systemName: "photo.fill")
                                .font(.caption)
                                .foregroundColor(PhotoHubPalette.orange)
                        )
                }
            }
            .frame(width: 46, height: 46)
            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .stroke(Color.white, lineWidth: 2.5)
            )
            .shadow(color: Color.black.opacity(0.28), radius: 5, y: 3)

            if cluster.count > 1 {
                Text(cluster.count > 999 ? "999+" : "\(cluster.count)")
                    .font(.system(size: 10, weight: .heavy).monospacedDigit())
                    .foregroundColor(.white)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(PhotoHubPalette.orange, in: Capsule())
                    .offset(x: 6, y: -6)
            }
        }
        .task(id: cluster.coverHash) {
            if let data = LocalProxyStore.shared.previewData(forHash: cluster.coverHash),
               let img = UIImage(data: data) {
                thumb = img
                return
            }
            if let data = try? await PhotoHubAPIClient(settings: settings).downloadPhotoPreviewData(hash: cluster.coverHash, size: "thumb"),
               let img = UIImage(data: data) {
                thumb = img
            }
        }
    }
}

private struct MapClusterPhotosSheet: View {
    let cluster: MapVisualCluster
    @ObservedObject var settings: AppSettings
    let onSelectPhoto: (ServerPhoto) -> Void
    @Environment(\.dismiss) private var dismiss

    private let columns = Array(repeating: GridItem(.flexible(), spacing: 6), count: 3)

    var body: some View {
        AdaptiveNavigationStack {
            ScrollView {
                LazyVGrid(columns: columns, spacing: 6) {
                    ForEach(cluster.photos) { photo in
                        Button {
                            onSelectPhoto(photo)
                        } label: {
                            MapClusterGridTile(photo: photo, settings: settings)
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(12)
            }
            .background(PhotoHubPalette.canvas)
            .navigationTitle("\(cluster.label) · \(cluster.count)")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .navigationBarTrailing) {
                    Button("Done") { dismiss() }
                }
            }
        }
    }
}

private struct MapClusterGridTile: View {
    let photo: ServerPhoto
    @ObservedObject var settings: AppSettings
    @State private var image: UIImage?

    var body: some View {
        ZStack(alignment: .bottomTrailing) {
            GeometryReader { geo in
                if let image {
                    Image(uiImage: image)
                        .resizable()
                        .scaledToFill()
                        .frame(width: geo.size.width, height: geo.size.width)
                        .clipped()
                } else {
                    PhotoHubPalette.softPeach
                        .frame(width: geo.size.width, height: geo.size.width)
                }
            }
            .aspectRatio(1, contentMode: .fit)
            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))

            if photo.isVideo {
                Image(systemName: "play.fill")
                    .font(.system(size: 10, weight: .bold))
                    .foregroundColor(.white)
                    .padding(5)
                    .background(Color.black.opacity(0.62), in: Circle())
                    .padding(5)
            }
        }
        .task(id: photo.hash) {
            if let data = LocalProxyStore.shared.previewData(forHash: photo.hash),
               let img = UIImage(data: data) {
                image = img
                return
            }
            if let data = try? await PhotoHubAPIClient(settings: settings).downloadPhotoPreviewData(hash: photo.hash, size: "thumb"),
               let img = UIImage(data: data) {
                image = img
            }
        }
    }
}

private extension View {
    @ViewBuilder
    func applyMapSheetDetents() -> some View {
        if #available(iOS 16.0, *) {
            self.presentationDetents([.medium, .large])
        } else {
            self
        }
    }
}
