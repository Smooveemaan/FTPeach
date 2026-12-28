import { useTranslation } from 'react-i18next';
import SelectMenu from '../../components/SelectMenu.tsx';
import type { SiteProtocol } from '../../shared/siteContracts.ts';

const PROTOCOLS: ReadonlyArray<{ value: SiteProtocol; label: string }> = [
  { value: 'ftp', label: 'FTP' },
  { value: 'ftps', label: 'FTPS' },
  { value: 'sftp', label: 'SFTP' },
  { value: 'webdav', label: 'WebDAV' },
];

interface ProtocolSelectProps {
  id?: string | undefined;
  labelledBy?: string | undefined;
  value: SiteProtocol;
  onChange: (protocol: SiteProtocol) => void;
  disabled?: boolean;
  label?: string;
}

export default function ProtocolSelect({ label, ...props }: ProtocolSelectProps) {
  const { t } = useTranslation();
  return (
    <SelectMenu
      {...props}
      label={label ?? t('siteManagerDialog.fields.protocol')}
      options={PROTOCOLS}
      rootClassName="protocol-select"
      triggerClassName="protocol-select-trigger"
      dropdownClassName="protocol-select-dropdown"
      caretClassName="protocol-select-caret"
    />
  );
}
