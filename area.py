"""North-up USDA NAIP exports for offline use. No arbitrary remote URLs."""
from hashlib import sha256
import json
import math
import urllib.parse
import urllib.request

NAIP_EXPORT_URL = "https://imagery.nationalmap.gov/arcgis/rest/services/USGSNAIPImagery/ImageServer/exportImage"
EARTH_METERS_PER_DEGREE = 6371008.8 * math.pi / 180
FIELD_PADDING_METERS = 60
SUPPORTED_DETAILS = (0.6, 1.2, 2.4)
MAX_IMAGE_EDGE_PX = 4096
MAX_IMAGE_PIXELS = 12_000_000
MAX_DOWNLOAD_BYTES = 16 * 1024 * 1024
DOWNLOAD_TIMEOUT_SECONDS = 50
JPEG_COMPRESSION_QUALITY = 92
JPEG_SOI_MARKER = b"\xff\xd8"
JPEG_EOI_MARKER = b"\xff\xd9"
CONUS_LON_MIN, CONUS_LON_MAX = -125, -66
CONUS_LAT_MIN, CONUS_LAT_MAX = 24, 50


def _collect_field_points(farm, field_id):
    """Gather polygon vertices for the selected field or all fields."""
    return [
        point
        for row in farm["fields"]
        if not field_id or row["id"] == field_id
        for point in row["points"]
    ]


def _compute_image_bounds(origin, points, detail):
    """Compute local metric extents, pixel dimensions, and WGS84 bounds."""
    lat, lon = origin
    meters_per_lon_deg = EARTH_METERS_PER_DEGREE * math.cos(math.radians(lat))
    east_coords, north_coords = zip(*points)

    min_east = min(east_coords) - FIELD_PADDING_METERS
    min_north = min(north_coords) - FIELD_PADDING_METERS
    width_m = max(east_coords) + FIELD_PADDING_METERS - min_east
    height_m = max(north_coords) + FIELD_PADDING_METERS - min_north

    cols = math.ceil(width_m / detail)
    rows = math.ceil(height_m / detail)

    if max(cols, rows) > MAX_IMAGE_EDGE_PX or cols * rows > MAX_IMAGE_PIXELS:
        raise ValueError("Choose a smaller area or a lower detail level.")

    # Convert top-left-origin local North/East meters back to WGS84 south-west/north-east corners.
    bbox = [
        lon + min_east / meters_per_lon_deg,
        lat - (min_north + height_m) / EARTH_METERS_PER_DEGREE,
        lon + (min_east + width_m) / meters_per_lon_deg,
        lat - min_north / EARTH_METERS_PER_DEGREE,
    ]

    if not (CONUS_LON_MIN <= bbox[0] < bbox[2] <= CONUS_LON_MAX and CONUS_LAT_MIN <= bbox[1] < bbox[3] <= CONUS_LAT_MAX):
        raise ValueError("NAIP coverage requires a field in the contiguous US.")

    return min_east, min_north, width_m, height_m, cols, rows, bbox


def coverage(farm, field, detail):
    """Calculate an export plan and pixel estimate for offline USDA NAIP imagery."""
    origin = farm.get("origin")
    points = _collect_field_points(farm, field)

    if not origin or not points or detail not in SUPPORTED_DETAILS:
        raise ValueError("Select a mapped field first.")

    min_east, min_north, width_m, height_m, cols, rows, bbox = _compute_image_bounds(
        origin, points, detail
    )

    return {
        "x": min_east,
        "y": min_north,
        "w": width_m,
        "h": height_m,
        "source": "USDA NAIP",
        "bounds": bbox,
        "size": [cols, rows],
        "detail": detail,
        "estimate": cols * rows,
    }


def download(info):
    """Fetch the planned NAIP JPEG image and return verified metadata plus bytes."""
    query = {
        "bbox": ",".join(map(str, info["bounds"])),
        "bboxSR": 4326,
        "imageSR": 4326,
        "size": ",".join(map(str, info["size"])),
        "format": "jpg",
        "compressionQuality": JPEG_COMPRESSION_QUALITY,
        "f": "image",
        "adjustAspectRatio": "false",
    }
    request_url = f"{NAIP_EXPORT_URL}?{urllib.parse.urlencode(query)}"

    with urllib.request.urlopen(request_url, timeout=DOWNLOAD_TIMEOUT_SECONDS) as response:
        data = response.read(MAX_DOWNLOAD_BYTES + 1)

    # Trim any trailing padding after the JPEG End-of-Image marker.
    eoi_index = data.rfind(JPEG_EOI_MARKER)
    if eoi_index >= 0:
        data = data[:eoi_index + len(JPEG_EOI_MARKER)]

    if (len(data) > MAX_DOWNLOAD_BYTES
            or not data.startswith(JPEG_SOI_MARKER)
            or not data.endswith(JPEG_EOI_MARKER)):
        raise ValueError("No usable aerial image returned.")

    image_id = sha256(data).hexdigest()[:32] + ".jpg"
    metadata = dict(info, id=image_id, bytes=len(data))
    return metadata, data


def _main():
    """CLI helper to export the default farm's high-detail offline map into a folder."""
    import pathlib
    import sys

    output_dir = pathlib.Path(sys.argv[1])
    farm_data = json.loads(pathlib.Path("data/farm.json").read_text())
    info, data = download(coverage(farm_data, "", SUPPORTED_DETAILS[0]))

    (output_dir / info["id"]).write_bytes(data)
    (output_dir / "offline.json").write_text(json.dumps(info))
    print(info["size"], len(data))


if __name__ == "__main__":
    _main()
