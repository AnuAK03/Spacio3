import React, { useEffect, useMemo, useRef, useState } from 'react';
import jsQR from 'jsqr';
import {
  Camera,
  CheckCircle,
  Clock,
  Key,
  MagnifyingGlass,
  MapPin,
  QrCode,
  Scan,
  ShieldWarning,
  SignOut,
  UploadSimple,
  X,
} from '@phosphor-icons/react';
import { BookingRecord, Facility, UserSession } from '../types/parkpool';

interface AttendantPortalViewProps {
  user: UserSession;
  facilities: Facility[];
  bookings: BookingRecord[];
  onVerifyEntry: (payload: {
    scannedInput: string;
    expectedFacilityId?: string;
    arrivalMinutesLate?: number;
  }) => Promise<{ ok: boolean; booking?: BookingRecord; error?: string }>;
  onConfirmDeparture: (bookingId: string) => Promise<void>;
  onLogout: () => void;
}

type VerifyMode = 'pin_or_token' | 'camera' | 'upload';
type QueueFilter = 'active_gate' | 'arriving' | 'parked' | 'past_expired';

function fmt12(min: number): string {
  const h24 = Math.floor(min / 60);
  const m = min % 60;
  const period = h24 >= 12 ? 'PM' : 'AM';
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h12}:${String(m).padStart(2, '0')} ${period}`;
}

export const AttendantPortalView: React.FC<AttendantPortalViewProps> = ({
  user,
  facilities,
  bookings,
  onVerifyEntry,
  onConfirmDeparture,
  onLogout,
}) => {
  const [selectedFacilityId, setSelectedFacilityId] = useState<string>('ALL');
  const [verifyMode, setVerifyMode] = useState<VerifyMode>('pin_or_token');
  const [manualInput, setManualInput] = useState('');
  const [arrivalMinutesLate, setArrivalMinutesLate] = useState(0);
  const [verifying, setVerifying] = useState(false);
  const [scanResult, setScanResult] = useState<{
    ok: boolean;
    message: string;
    booking?: BookingRecord;
  } | null>(null);

  const [cameraActive, setCameraActive] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const rafRef = useRef<number | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [queueFilter, setQueueFilter] = useState<QueueFilter>('active_gate');
  const [searchQuery, setSearchQuery] = useState('');
  const [departingId, setDepartingId] = useState<string | null>(null);

  const stopCamera = () => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    setCameraActive(false);
  };

  useEffect(() => {
    return () => {
      stopCamera();
    };
  }, []);

  const isExpiredOrPast = (b: BookingRecord) => {
    const pastClock =
      b.status !== 'checked-in' &&
      b.status !== 'occupied' &&
      Boolean(b.expiresAt && Date.now() >= Date.parse(b.expiresAt));
    return (
      b.status === 'completed' ||
      b.status === 'cancelled' ||
      b.status === 'expired' ||
      pastClock
    );
  };

  const facilityBookings = useMemo(() => {
    if (selectedFacilityId === 'ALL') return bookings;
    return bookings.filter((b) => b.facilityId === selectedFacilityId);
  }, [bookings, selectedFacilityId]);

  const arrivingCount = useMemo(
    () =>
      facilityBookings.filter(
        (b) => (b.status === 'confirmed' || b.status === 'held') && !isExpiredOrPast(b)
      ).length,
    [facilityBookings]
  );

  const parkedCount = useMemo(
    () =>
      facilityBookings.filter(
        (b) => b.status === 'checked-in' || b.status === 'occupied'
      ).length,
    [facilityBookings]
  );

  const filteredQueue = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return facilityBookings.filter((bk) => {
      const past = isExpiredOrPast(bk);
      if (queueFilter === 'active_gate') {
        if (past) return false;
      } else if (queueFilter === 'arriving') {
        if (past || (bk.status !== 'confirmed' && bk.status !== 'held')) return false;
      } else if (queueFilter === 'parked') {
        if (bk.status !== 'checked-in' && bk.status !== 'occupied') return false;
      } else if (queueFilter === 'past_expired') {
        if (!past) return false;
      }

      if (!q) return true;
      return (
        bk.id.toLowerCase().includes(q) ||
        bk.accessCode.toLowerCase().includes(q) ||
        bk.driverName.toLowerCase().includes(q) ||
        (bk.vehiclePlate || '').toLowerCase().includes(q) ||
        bk.vehicleLabel.toLowerCase().includes(q) ||
        (bk.driverLicense || '').toLowerCase().includes(q) ||
        bk.spaceCode.toLowerCase().includes(q)
      );
    });
  }, [facilityBookings, queueFilter, searchQuery]);

  const submitGateCode = async (rawValue: string) => {
    const cleaned = rawValue.trim();
    if (!cleaned) {
      setScanResult({
        ok: false,
        message: 'Enter a Spot Access PIN, Entry QR code payload, or Booking ID.',
      });
      return;
    }
    setVerifying(true);
    setScanResult(null);
    try {
      const res = await onVerifyEntry({
        scannedInput: cleaned,
        expectedFacilityId:
          selectedFacilityId !== 'ALL' ? selectedFacilityId : undefined,
        arrivalMinutesLate,
      });
      if (res.ok && res.booking) {
        setScanResult({
          ok: true,
          message: `Verified entry for ${res.booking.driverName} (${
            res.booking.vehiclePlate || res.booking.vehicleLabel
          }) at Spot ${res.booking.spaceCode}.`,
          booking: res.booking,
        });
        setManualInput('');
      } else {
        setScanResult({
          ok: false,
          message: res.error || 'Verification failed. Check the QR token or Spot Access PIN.',
        });
      }
    } finally {
      setVerifying(false);
    }
  };

  const startCameraScanner = async () => {
    setCameraError(null);
    setScanResult(null);
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setCameraError(
        'Camera access is unavailable in this browser. Upload a QR photo or enter the Spot Access PIN.'
      );
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' } },
        audio: false,
      });
      streamRef.current = stream;
      setCameraActive(true);

      const attachAndScan = () => {
        const video = videoRef.current;
        const canvas = canvasRef.current;
        if (!video || !canvas) return;
        video.srcObject = stream;
        void video.play().catch(() => {});

        const tick = () => {
          if (!streamRef.current || !videoRef.current || !canvasRef.current) return;
          const v = videoRef.current;
          if (v.readyState >= HTMLMediaElement.HAVE_ENOUGH_DATA && v.videoWidth > 0) {
            const c = canvasRef.current;
            c.width = v.videoWidth;
            c.height = v.videoHeight;
            const ctx = c.getContext('2d');
            if (ctx) {
              ctx.drawImage(v, 0, 0, c.width, c.height);
              const imgData = ctx.getImageData(0, 0, c.width, c.height);
              const code = jsQR(imgData.data, imgData.width, imgData.height, {
                inversionAttempts: 'dontInvert',
              });
              if (code?.data) {
                stopCamera();
                void submitGateCode(code.data);
                return;
              }
            }
          }
          rafRef.current = requestAnimationFrame(tick);
        };
        rafRef.current = requestAnimationFrame(tick);
      };

      window.setTimeout(attachAndScan, 80);
    } catch {
      setCameraError(
        'Camera permission was denied or no camera was detected. Use QR photo upload or enter the Spot Access PIN.'
      );
      setCameraActive(false);
    }
  };

  const handleUploadQrImage = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setScanResult(null);
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        const c = document.createElement('canvas');
        c.width = img.width;
        c.height = img.height;
        const ctx = c.getContext('2d');
        if (!ctx) {
          setScanResult({ ok: false, message: 'Could not read uploaded QR image.' });
          return;
        }
        ctx.drawImage(img, 0, 0);
        const imgData = ctx.getImageData(0, 0, c.width, c.height);
        const decoded = jsQR(imgData.data, imgData.width, imgData.height);
        if (!decoded?.data) {
          setScanResult({
            ok: false,
            message: 'No valid QR pass detected in image. Try entering the Spot Access PIN.',
          });
          return;
        }
        void submitGateCode(decoded.data);
      };
      img.onerror = () =>
        setScanResult({ ok: false, message: 'Invalid image file selected.' });
      img.src = String(reader.result || '');
    };
    reader.readAsDataURL(file);
  };

  const handleModeSwitch = (nextMode: VerifyMode) => {
    if (nextMode !== 'camera') {
      stopCamera();
    }
    setVerifyMode(nextMode);
  };

  return (
    <div className="space-y-6">
      {/* Gate Attendant Location & Shift Header */}
      <section className="rounded-2xl border border-black/[0.08] bg-white p-5 sm:p-6 shadow-sm">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
          <div>
            <div className="caption-3 uppercase tracking-wider text-[#0F766E]">
              Gate Attendant Workspace · {user.organization}
            </div>
            <h1 className="heading-5 mt-1 text-[#111827]">
              Gate QR & Spot Access PIN Verification
            </h1>
            <p className="body-6 mt-1 text-[#4B5563]">
              Scan arriving drivers&apos; QR passes at the parking entrance or enter their Spot Access PIN manually to unlock entry.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <div>
              <label htmlFor="att-facility" className="caption-4 mb-1 block text-[#4B5563]">
                Stationed location
              </label>
              <select
                id="att-facility"
                value={selectedFacilityId}
                onChange={(e) => setSelectedFacilityId(e.target.value)}
                className="caption-3 rounded-xl border border-black/[0.1] bg-[#F8F7F4] px-3 py-2 text-[#111827] focus:border-[#0F766E] focus:bg-white focus:outline-none"
              >
                <option value="ALL">All Verified Locations ({facilities.length})</option>
                {facilities.map((fac) => (
                  <option key={fac.id} value={fac.id}>
                    {fac.name}
                  </option>
                ))}
              </select>
            </div>

            <div className="flex items-center gap-3 rounded-xl border border-black/[0.08] bg-[#F8F7F4] px-4 py-2">
              <div className="text-center">
                <div className="title-4 tabular-nums text-[#0F766E]">{arrivingCount}</div>
                <div className="caption-5 text-[#4B5563]">Arriving</div>
              </div>
              <div className="h-6 w-px bg-black/[0.08]" />
              <div className="text-center">
                <div className="title-4 tabular-nums text-[#111827]">{parkedCount}</div>
                <div className="caption-5 text-[#4B5563]">Parked</div>
              </div>
            </div>

            <button
              type="button"
              onClick={onLogout}
              className="inline-flex items-center gap-1.5 rounded-xl border border-black/[0.1] bg-white px-3 py-2 button-xsm text-[#374151] transition-colors duration-200 hover:border-rose-300 hover:text-rose-700"
            >
              <SignOut className="h-4 w-4" weight="bold" />
              <span>Sign out</span>
            </button>
          </div>
        </div>
      </section>

      <div className="grid grid-cols-1 gap-6 xl:grid-cols-12">
        {/* Left: Gate Scanner & PIN Check-in */}
        <section className="rounded-2xl border border-black/[0.08] bg-white p-5 sm:p-6 shadow-sm xl:col-span-5 xl:self-start">
          <div className="flex items-center gap-2 title-3 text-[#111827]">
            <Scan className="h-5 w-5 text-[#0F766E]" weight="bold" />
            <h2>Verify Arriving Vehicle</h2>
          </div>
          <p className="caption-5 mt-1 text-[#4B5563]">
            Choose camera QR scan, QR image upload, or manual Spot Access PIN / QR token entry.
          </p>

          <div
            role="tablist"
            aria-label="Attendant verification method"
            className="mt-4 grid grid-cols-3 gap-1 rounded-xl border border-black/[0.08] bg-[#F3F2EE] p-1"
          >
            <button
              type="button"
              role="tab"
              aria-selected={verifyMode === 'pin_or_token'}
              onClick={() => handleModeSwitch('pin_or_token')}
              className={`flex items-center justify-center gap-1.5 rounded-lg py-2 button-xsm transition-all duration-200 ${
                verifyMode === 'pin_or_token'
                  ? 'bg-white text-[#0F766E] shadow-xs'
                  : 'text-[#4B5563] hover:text-[#111827]'
              }`}
            >
              <Key className="h-3.5 w-3.5" weight="bold" />
              <span>PIN / Token</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={verifyMode === 'camera'}
              onClick={() => handleModeSwitch('camera')}
              className={`flex items-center justify-center gap-1.5 rounded-lg py-2 button-xsm transition-all duration-200 ${
                verifyMode === 'camera'
                  ? 'bg-white text-[#0F766E] shadow-xs'
                  : 'text-[#4B5563] hover:text-[#111827]'
              }`}
            >
              <Camera className="h-3.5 w-3.5" weight="bold" />
              <span>Camera QR</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={verifyMode === 'upload'}
              onClick={() => handleModeSwitch('upload')}
              className={`flex items-center justify-center gap-1.5 rounded-lg py-2 button-xsm transition-all duration-200 ${
                verifyMode === 'upload'
                  ? 'bg-white text-[#0F766E] shadow-xs'
                  : 'text-[#4B5563] hover:text-[#111827]'
              }`}
            >
              <UploadSimple className="h-3.5 w-3.5" weight="bold" />
              <span>Upload QR</span>
            </button>
          </div>

          <div className="mt-4">
            {verifyMode === 'pin_or_token' && (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void submitGateCode(manualInput);
                }}
                className="space-y-3"
              >
                <div>
                  <label htmlFor="att-pin-input" className="caption-3 mb-1 block text-[#374151]">
                    Spot Access PIN, QR token, or Booking ID
                  </label>
                  <input
                    id="att-pin-input"
                    type="text"
                    value={manualInput}
                    onChange={(e) => setManualInput(e.target.value)}
                    placeholder="e.g. PKP-904-A1 or PKP-RIDER:..."
                    className="w-full rounded-xl border border-black/[0.1] bg-[#F8F7F4] px-3 py-2.5 font-mono caption-4 text-[#111827] focus:border-[#0F766E] focus:bg-white focus:outline-none"
                  />
                </div>

                <div>
                  <label htmlFor="att-late-mins" className="caption-4 mb-1 block text-[#4B5563]">
                    Arrival offset from start time (minutes, if late)
                  </label>
                  <input
                    id="att-late-mins"
                    type="number"
                    min={0}
                    max={240}
                    value={arrivalMinutesLate}
                    onChange={(e) => setArrivalMinutesLate(Math.max(0, Number(e.target.value) || 0))}
                    className="w-full rounded-xl border border-black/[0.1] bg-[#F8F7F4] px-3 py-2 caption-4 text-[#111827]"
                  />
                </div>

                <button
                  type="submit"
                  disabled={verifying || !manualInput.trim()}
                  className="flex w-full items-center justify-center gap-2 rounded-xl bg-[#0F766E] px-4 py-2.5 button-sm text-white transition-all duration-200 hover:bg-[#0D5D56] active:scale-[0.98] disabled:opacity-50"
                >
                  <QrCode className="h-4 w-4" weight="bold" />
                  <span>{verifying ? 'Verifying gate pass...' : 'Verify PIN / QR & Check In'}</span>
                </button>
              </form>
            )}

            {verifyMode === 'camera' && (
              <div className="space-y-3">
                {!cameraActive ? (
                  <div className="rounded-xl border border-dashed border-black/[0.15] bg-[#F8F7F4] p-5 text-center">
                    <Camera className="mx-auto h-8 w-8 text-[#0F766E]" weight="duotone" />
                    <p className="caption-4 mt-2 text-[#4B5563]">
                      Point the gate camera at the driver&apos;s Show QR Code screen to check them in automatically.
                    </p>
                    <button
                      type="button"
                      onClick={() => void startCameraScanner()}
                      className="mt-3 inline-flex items-center gap-2 rounded-xl bg-[#0F766E] px-4 py-2 button-xsm text-white hover:bg-[#0D5D56]"
                    >
                      <Camera className="h-4 w-4" weight="bold" />
                      <span>Start Gate Camera</span>
                    </button>
                  </div>
                ) : (
                  <div className="relative overflow-hidden rounded-xl border border-[#0F766E] bg-black">
                    <video
                      ref={videoRef}
                      playsInline
                      muted
                      className="aspect-video w-full object-cover"
                    />
                    <canvas ref={canvasRef} className="hidden" />
                    <button
                      type="button"
                      onClick={stopCamera}
                      className="absolute right-3 top-3 inline-flex items-center gap-1 rounded-lg bg-black/70 px-2.5 py-1.5 caption-4 text-white hover:bg-black"
                    >
                      <X className="h-3.5 w-3.5" />
                      <span>Stop</span>
                    </button>
                  </div>
                )}

                {cameraError && (
                  <div className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 caption-4 text-amber-900">
                    {cameraError}
                  </div>
                )}
              </div>
            )}

            {verifyMode === 'upload' && (
              <div className="rounded-xl border border-dashed border-black/[0.15] bg-[#F8F7F4] p-5 text-center">
                <UploadSimple className="mx-auto h-8 w-8 text-[#0F766E]" weight="duotone" />
                <p className="caption-4 mt-2 text-[#4B5563]">
                  Upload a screenshot or photo of the driver&apos;s Entry QR Pass to verify booking authenticity.
                </p>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/*"
                  onChange={handleUploadQrImage}
                  className="hidden"
                />
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="mt-3 inline-flex items-center gap-2 rounded-xl bg-[#0F766E] px-4 py-2 button-xsm text-white hover:bg-[#0D5D56]"
                >
                  <UploadSimple className="h-4 w-4" weight="bold" />
                  <span>Select QR Pass Image</span>
                </button>
              </div>
            )}
          </div>

          {scanResult && (
            <div
              role="status"
              className={`mt-4 rounded-xl border p-4 ${
                scanResult.ok
                  ? 'border-emerald-200 bg-emerald-50 text-emerald-950'
                  : 'border-rose-200 bg-rose-50 text-rose-900'
              }`}
            >
              <div className="flex items-start gap-2.5">
                {scanResult.ok ? (
                  <CheckCircle className="mt-0.5 h-5 w-5 shrink-0 text-[#047857]" weight="fill" />
                ) : (
                  <ShieldWarning className="mt-0.5 h-5 w-5 shrink-0 text-rose-600" weight="fill" />
                )}
                <div className="min-w-0 space-y-1">
                  <div className="title-5">{scanResult.ok ? 'Gate Check-In Approved' : 'Verification Failed'}</div>
                  <div className="caption-4">{scanResult.message}</div>
                  {scanResult.booking && (
                    <div className="caption-5 pt-1 text-emerald-900">
                      License: <span className="font-mono">{scanResult.booking.driverLicense || 'Verified'}</span> ·
                      Window: {fmt12(scanResult.booking.startMin)}–{fmt12(scanResult.booking.endMin)} ·
                      Expires: {fmt12(scanResult.booking.expiryMin ?? scanResult.booking.endMin + 30)}
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}
        </section>

        {/* Right: Arriving & Parked Gate Queue */}
        <section className="rounded-2xl border border-black/[0.08] bg-white p-5 sm:p-6 shadow-sm xl:col-span-7">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <h2 className="title-3 text-[#111827]">
                Location Gate Queue ({filteredQueue.length})
              </h2>
              <p className="caption-5 text-[#4B5563]">
                Inspect confirmed arrivals, vehicle plates, driving licenses, and fixed 30-min post-end expiry times.
              </p>
            </div>

            <div className="relative w-full sm:w-64">
              <MagnifyingGlass className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-[#4B5563]" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search plate, PIN, booking..."
                className="w-full rounded-xl border border-black/[0.1] bg-[#F8F7F4] py-2 pl-9 pr-3 caption-4 text-[#111827] focus:border-[#0F766E] focus:bg-white focus:outline-none"
              />
            </div>
          </div>

          <div className="mt-4 flex flex-wrap gap-1 rounded-xl border border-black/[0.08] bg-[#F3F2EE] p-1">
            {(
              [
                { id: 'active_gate', label: 'Arriving & Parked' },
                { id: 'arriving', label: 'Arriving (Confirmed)' },
                { id: 'parked', label: 'Parked Now' },
                { id: 'past_expired', label: 'Past & Expired' },
              ] as const
            ).map((tab) => {
              const active = queueFilter === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setQueueFilter(tab.id)}
                  className={`button-xsm rounded-lg px-3 py-1.5 transition-all duration-200 ${
                    active
                      ? 'bg-white text-[#111827] shadow-xs'
                      : 'text-[#4B5563] hover:text-[#111827]'
                  }`}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>

          <div className="mt-4 space-y-3">
            {filteredQueue.length === 0 ? (
              <div className="rounded-xl border border-dashed border-black/[0.12] bg-[#F8F7F4] p-6 text-center caption-4 text-[#4B5563]">
                No bookings match this filter right now.
              </div>
            ) : (
              filteredQueue.map((bk) => {
                const expiryMin = bk.expiryMin ?? bk.endMin + 30;
                const expired = isExpiredOrPast(bk);
                const statusLabel =
                  bk.status === 'checked-in' || bk.status === 'occupied'
                    ? 'Parked in bay'
                    : expired
                    ? bk.status === 'completed'
                      ? 'Checked out'
                      : 'Expired'
                    : bk.status === 'confirmed'
                    ? 'Confirmed · Awaiting gate entry'
                    : 'Hold pending payment';

                return (
                  <div
                    key={bk.id}
                    className="rounded-xl border border-black/[0.08] bg-[#F8F7F4] p-4"
                  >
                    <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-start">
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-2 caption-4">
                          <span
                            className={`font-semibold ${
                              bk.status === 'checked-in' || bk.status === 'occupied'
                                ? 'text-[#047857]'
                                : expired
                                ? 'text-rose-700'
                                : 'text-[#0F766E]'
                            }`}
                          >
                            {statusLabel}
                          </span>
                          <span aria-hidden="true" className="text-black/20">
                            ·
                          </span>
                          <span className="font-mono text-[#111827]">{bk.id}</span>
                          <span aria-hidden="true" className="text-black/20">
                            ·
                          </span>
                          <span className="flex items-center gap-1 text-[#374151]">
                            <Clock className="h-3.5 w-3.5 text-[#0F766E]" />
                            {fmt12(bk.startMin)}–{fmt12(bk.endMin)} (Expires {fmt12(expiryMin)})
                          </span>
                        </div>

                        <div className="title-4 text-[#111827]">
                          {bk.facilityName} · Spot {bk.spaceCode}
                        </div>

                        <div className="caption-4 flex flex-wrap items-center gap-x-3 gap-y-1 text-[#374151]">
                          <span>
                            Driver: <strong className="text-[#111827]">{bk.driverName}</strong>
                          </span>
                          {bk.driverLicense && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span className="font-mono">DL: {bk.driverLicense}</span>
                            </>
                          )}
                          <span aria-hidden="true">·</span>
                          <span>
                            {bk.vehicleLabel}
                            {bk.vehiclePlate ? ` (${bk.vehiclePlate})` : ''}
                          </span>
                        </div>

                        <div className="caption-5 flex flex-wrap items-center gap-3 text-[#4B5563]">
                          <span className="flex items-center gap-1">
                            <MapPin className="h-3.5 w-3.5 text-[#C83709]" weight="fill" />
                            {bk.entranceLabel}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span>
                            Spot Access PIN:{' '}
                            <strong className="font-mono text-[#4338CA]">{bk.accessCode}</strong>
                          </span>
                        </div>
                      </div>

                      <div className="flex shrink-0 flex-wrap items-center gap-2">
                        {bk.status === 'confirmed' && !expired && (
                          <button
                            type="button"
                            disabled={verifying}
                            onClick={() => {
                              setVerifyMode('pin_or_token');
                              setManualInput(bk.accessCode);
                              void submitGateCode(bk.accessCode);
                            }}
                            className="inline-flex items-center gap-1.5 rounded-lg bg-[#0F766E] px-3 py-2 button-xsm text-white hover:bg-[#0D5D56] disabled:opacity-50"
                          >
                            <CheckCircle className="h-3.5 w-3.5" weight="fill" />
                            <span>Verify with PIN</span>
                          </button>
                        )}
                        {(bk.status === 'checked-in' || bk.status === 'occupied') && (
                          <button
                            type="button"
                            disabled={departingId === bk.id}
                            onClick={async () => {
                              setDepartingId(bk.id);
                              try {
                                await onConfirmDeparture(bk.id);
                              } finally {
                                setDepartingId(null);
                              }
                            }}
                            className="inline-flex items-center gap-1.5 rounded-lg bg-[#111827] px-3 py-2 button-xsm text-white hover:bg-black disabled:opacity-50"
                          >
                            <CheckCircle className="h-3.5 w-3.5" weight="bold" />
                            <span>
                              {departingId === bk.id
                                ? 'Confirming exit...'
                                : 'Confirm Exit & Reopen Spot'}
                            </span>
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </section>
      </div>
    </div>
  );
};
