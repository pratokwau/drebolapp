; Drebol VPN Windows installer (NSIS, per-user, без прав администратора)
; Собирается makensis в Linux поверх electron-builder win-unpacked:
; electron-builder NSIS на Linux требует wine, makensis — нет.
Unicode True
!ifndef VERSION
  !define VERSION "0.1.0"
!endif
!ifndef SRC
  !define SRC "dist/win-unpacked"
!endif
!ifndef OUTFILE
  !define OUTFILE "dist/Drebol-VPN-Windows-${VERSION}.exe"
!endif
Name "Drebol VPN"
OutFile "${OUTFILE}"
InstallDir "$LOCALAPPDATA\Programs\Drebol VPN"
RequestExecutionLevel user
Icon "icon.ico"
UninstallIcon "icon.ico"
SetCompressor /SOLID lzma
VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "Drebol VPN"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "CompanyName" "Drebol VPN"
VIAddVersionKey "FileDescription" "Drebol VPN — установщик для Windows"
Section "Install"
  SetOutPath "$INSTDIR"
  File /r "${SRC}/*"
  CreateShortcut "$DESKTOP\Drebol VPN.lnk" "$INSTDIR\Drebol VPN.exe" "" "$INSTDIR\resources\icon.ico"
  CreateDirectory "$SMPROGRAMS\Drebol VPN"
  CreateShortcut "$SMPROGRAMS\Drebol VPN\Drebol VPN.lnk" "$INSTDIR\Drebol VPN.exe" "" "$INSTDIR\resources\icon.ico"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\DrebolVPN" "DisplayName" "Drebol VPN"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\DrebolVPN" "UninstallString" "$INSTDIR\Uninstall.exe"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\DrebolVPN" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\DrebolVPN" "DisplayIcon" "$INSTDIR\resources\icon.ico"
SectionEnd
Section "Uninstall"
  RMDir /r "$INSTDIR"
  Delete "$DESKTOP\Drebol VPN.lnk"
  RMDir /r "$SMPROGRAMS\Drebol VPN"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\DrebolVPN"
  DeleteRegKey HKCU "Software\Classes\drebol"
SectionEnd
